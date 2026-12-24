import { KAFKA_TOPICS, OutboxEventType } from '@app/common';
import { jest } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { type MicroserviceOptions, Transport } from '@nestjs/microservices';
import { Test } from '@nestjs/testing';
import type { Consumer } from 'kafkajs';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { AppModule } from '../apps/transaction-service/src/app.module';
import { TransferService } from '../apps/transaction-service/src/application/services/transfer.service';
import { TransferStatus } from '../apps/transaction-service/src/domain/entities/transfer.entity';
import {
  TRANSFER_REPOSITORY,
  type TransferRepository,
} from '../apps/transaction-service/src/domain/repositories/transfer.repository';
import { WALLET_RESULT_RUN } from '../apps/transaction-service/src/infrastructure/messaging/kafka.constants';
import { KafkaProducerService } from '../apps/transaction-service/src/infrastructure/messaging/kafka.producer.service';

async function waitFor(
  condition: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    if (Date.now() >= deadline)
      throw new Error('Timed out waiting for wallet result');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// Only start the transaction consumer so the test controls wallet message order.
describe('Credit before debit (e2e)', () => {
  let app: INestApplication;
  let consumer: Consumer;
  const groupId = `credit-order-${uuidv7()}`;

  async function startConsumer() {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    const server = app.connectMicroservice<MicroserviceOptions>({
      transport: Transport.KAFKA,
      options: {
        run: WALLET_RESULT_RUN,
        client: {
          brokers: [process.env['KAFKA_BROKER'] ?? 'localhost:9092'],
          retry: { initialRetryTime: 100, retries: 5 },
        },
        consumer: {
          groupId,
          maxWaitTimeInMs: 250,
          sessionTimeout: 6000,
          heartbeatInterval: 100,
          rebalanceTimeout: 5000,
        },
      },
    });
    await app.startAllMicroservices();
    await app.init();
    [, consumer] = server.unwrap<[unknown, Consumer, unknown]>();
  }

  beforeAll(startConsumer, 60000);

  afterAll(async () => {
    await app.close();
  }, 30000);

  it('reloads the transfer on redelivery after a conditional save loses a race', async () => {
    const service = app.get(TransferService);
    const senderWalletId = uuidv7();
    const receiverWalletId = uuidv7();
    const amount = 500;
    const { transferId } = await service.createTransfer(
      senderWalletId,
      receiverWalletId,
      amount,
    );
    await service.applyWalletResult(transferId, (transfer) =>
      transfer.recordDebit(),
    );
    const repository = app.get<TransferRepository>(TRANSFER_REPOSITORY);
    const find = repository.findById.bind(repository);
    const read = jest.spyOn(repository, 'findById');
    const persist = repository.save.bind(repository);
    let conflict = true;
    const save = jest
      .spyOn(repository, 'save')
      .mockImplementation(async (transfer) => {
        if (transfer.state.transferId === transferId && conflict) {
          conflict = false;
          return false;
        }
        return persist(transfer);
      });
    try {
      app
        .get(KafkaProducerService)
        .publish(KAFKA_TOPICS.WALLET_CREDITED, transferId, {
          transferId,
          walletId: receiverWalletId,
          amount,
          timestamp: new Date().toISOString(),
        });
      await waitFor(
        async () =>
          (await find(transferId))?.state.status === TransferStatus.COMPLETED,
      );
      expect(
        read.mock.calls.filter(([id]) => id === transferId).length,
      ).toBeGreaterThanOrEqual(2);
    } finally {
      save.mockRestore();
      read.mockRestore();
    }
  }, 15000);

  it.each([
    [
      KAFKA_TOPICS.WALLET_CREDITED,
      TransferStatus.COMPLETED,
      OutboxEventType.TRANSFER_COMPLETED,
    ],
    [
      KAFKA_TOPICS.WALLET_CREDIT_FAILED,
      TransferStatus.FAILED,
      OutboxEventType.TRANSFER_FAILED,
    ],
  ])(
    'replays %s after the debit arrives',
    async (topic, status, eventType) => {
      const senderWalletId = uuidv7();
      const receiverWalletId = uuidv7();
      const amount = 500;
      const service = app.get(TransferService);
      const { transferId } = await service.createTransfer(
        senderWalletId,
        receiverWalletId,
        amount,
      );
      const producer = app.get(KafkaProducerService);
      const repository = app.get<TransferRepository>(TRANSFER_REPOSITORY);
      const find = repository.findById.bind(repository);
      const common = {
        transferId,
        amount,
        timestamp: new Date().toISOString(),
      };

      const pause = jest.spyOn(consumer, 'pause');
      try {
        producer.publish(topic, transferId, {
          ...common,
          walletId: receiverWalletId,
          ...(topic === KAFKA_TOPICS.WALLET_CREDIT_FAILED
            ? { senderWalletId, reason: 'Credit rejected' }
            : {}),
        });
        await waitFor(() => pause.mock.calls.length >= 2);
        expect(pause).toHaveBeenCalledWith([
          { topic, partitions: [expect.any(Number)] },
        ]);
        expect((await find(transferId))?.state.status).toBe(
          TransferStatus.PENDING,
        );
        producer.publish(KAFKA_TOPICS.WALLET_DEBITED, transferId, {
          ...common,
          walletId: senderWalletId,
          receiverWalletId,
        });
        await waitFor(
          async () => (await find(transferId))?.state.status === status,
        );
        const events = await app
          .get(DataSource)
          .query(
            'SELECT event_type FROM outbox WHERE aggregate_id = $1 AND event_type <> $2',
            [transferId, OutboxEventType.TRANSFER_INITIATED],
          );
        expect(events).toEqual([{ event_type: eventType }]);
      } finally {
        pause.mockRestore();
      }
    },
    25000,
  );

  it('processes unrelated debits and retains an early credit across restart', async () => {
    const service = app.get(TransferService);
    const sender = uuidv7();
    const receiver = uuidv7();
    const { transferId } = await service.createTransfer(sender, receiver, 500);
    const other = await service.createTransfer(sender, receiver, 500);
    const producer = app.get(KafkaProducerService);
    const common = { amount: 500, timestamp: new Date().toISOString() };
    const debit = { ...common, walletId: sender, receiverWalletId: receiver };
    producer.publish(KAFKA_TOPICS.WALLET_CREDITED, transferId, {
      ...common,
      transferId,
      walletId: receiver,
    });
    await waitFor(() =>
      consumer.paused().some((p) => p.topic === KAFKA_TOPICS.WALLET_CREDITED),
    );
    producer.publish(KAFKA_TOPICS.WALLET_DEBITED, other.transferId, {
      ...debit,
      transferId: other.transferId,
    });
    const statusOf = async (id: string) =>
      (await app.get<TransferRepository>(TRANSFER_REPOSITORY).findById(id))
        ?.state.status;
    await waitFor(
      async () => (await statusOf(other.transferId)) === TransferStatus.DEBITED,
    );
    expect(await statusOf(transferId)).toBe(TransferStatus.PENDING);
    await app.close();
    await startConsumer();
    app
      .get(KafkaProducerService)
      .publish(KAFKA_TOPICS.WALLET_DEBITED, transferId, {
        ...debit,
        transferId,
      });
    await waitFor(
      async () => (await statusOf(transferId)) === TransferStatus.COMPLETED,
    );
  }, 60000);
});
