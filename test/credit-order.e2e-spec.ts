import {
  KAFKA_TOPICS,
  OutboxEventType,
  parseMoney,
  parseTransferId,
  parseWalletId,
  type TransferId,
} from '@app/common';
import { jest } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { type MicroserviceOptions, Transport } from '@nestjs/microservices';
import { Test } from '@nestjs/testing';
import type { Consumer, Producer } from 'kafkajs';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { AppModule } from '../apps/transaction-service/src/app.module';
import { TransferService } from '../apps/transaction-service/src/application/services/transfer.service';
import { TransferStatus } from '../apps/transaction-service/src/domain/entities/transfer.entity';
import {
  TRANSFER_REPOSITORY,
  type TransferRepository,
} from '../apps/transaction-service/src/domain/repositories/transfer.repository';

// Only start the transaction consumer so the test controls wallet message order.
describe('Credit before debit (e2e)', () => {
  let app: INestApplication;
  let producer: Producer;
  let service: TransferService;
  let repository: TransferRepository;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    const server = app.connectMicroservice<MicroserviceOptions>({
      transport: Transport.KAFKA,
      options: {
        client: {
          brokers: [process.env['KAFKA_BROKER'] ?? 'localhost:9092'],
          retry: { initialRetryTime: 100, retries: 5 },
        },
        consumer: {
          groupId: `credit-order-${uuidv7()}`,
          sessionTimeout: 6000,
          heartbeatInterval: 100,
          rebalanceTimeout: 5000,
        },
      },
    });
    await app.startAllMicroservices();
    await app.init();
    [, , producer] = server.unwrap<[unknown, Consumer, Producer]>();
    service = app.get(TransferService);
    repository = app.get<TransferRepository>(TRANSFER_REPOSITORY);
  }, 60000);

  afterAll(async () => {
    await app.close();
  }, 30000);

  async function createTransfer(): Promise<TransferId> {
    const { transferId } = await service.createTransfer(
      parseWalletId(uuidv7()),
      parseWalletId(uuidv7()),
      parseMoney(500),
    );
    return parseTransferId(transferId);
  }

  // A fixed partition guarantees that messages in one topic share an order.
  async function send(topic: string, transferIds: string[]): Promise<void> {
    await producer.send({
      topic,
      messages: transferIds.map((transferId) => ({
        key: transferId,
        partition: 0,
        value: JSON.stringify({
          transferId,
          protocolVersion: 2,
          reason: 'Credit rejected',
        }),
      })),
    });
  }

  async function statusOf(
    transferId: string,
  ): Promise<TransferStatus | undefined> {
    const [row] = await app
      .get(DataSource)
      .query<{ status: TransferStatus }[]>(
        'SELECT status FROM transfers WHERE transfer_id = $1',
        [transferId],
      );
    return row?.status;
  }

  async function waitForStatus(
    transferId: string,
    status: TransferStatus,
  ): Promise<void> {
    const deadline = Date.now() + 10_000;
    while ((await statusOf(transferId)) !== status) {
      if (Date.now() >= deadline)
        throw new Error(`Timed out waiting for ${transferId} to be ${status}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async function resultEvents(transferId: string): Promise<string[]> {
    const rows = await app
      .get(DataSource)
      .query<{ event_type: string }[]>(
        'SELECT event_type FROM outbox WHERE aggregate_id = $1 AND event_type <> $2',
        [transferId, OutboxEventType.TRANSFER_INITIATED],
      );
    return rows.map((row) => row.event_type);
  }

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
    'settles %s before the debit arrives and ignores the late debit',
    async (topic, status, eventType) => {
      const transferId = await createTransfer();
      await send(topic, [transferId]);
      await waitForStatus(transferId, status);

      // The second debit shows that the late one ahead of it was handled.
      const marker = await createTransfer();
      await send(KAFKA_TOPICS.WALLET_DEBITED, [transferId, marker]);
      await waitForStatus(marker, TransferStatus.DEBITED);
      expect(await statusOf(transferId)).toBe(status);
      expect(await resultEvents(transferId)).toEqual([eventType]);
    },
    25000,
  );

  it.each([
    [KAFKA_TOPICS.WALLET_DEBITED, TransferStatus.DEBITED],
    [KAFKA_TOPICS.WALLET_DEBIT_FAILED, TransferStatus.FAILED],
    [KAFKA_TOPICS.WALLET_CREDITED, TransferStatus.COMPLETED],
    [KAFKA_TOPICS.WALLET_CREDIT_FAILED, TransferStatus.FAILED],
    [KAFKA_TOPICS.WALLET_TRANSFER_RECOVERED, TransferStatus.COMPLETED],
  ])(
    'skips unusable %s messages without blocking the partition',
    async (topic, status) => {
      // A new group starts at the latest offset until its first commit.
      const first = await createTransfer();
      const unconfirmed = await createTransfer();
      const last = await createTransfer();
      const result = { protocolVersion: 2, reason: null, status: 'COMPLETED' };
      const publish = (payloads: unknown[]) =>
        producer.send({
          topic,
          messages: payloads.map((payload) => ({
            partition: 0,
            value: payload === null ? null : JSON.stringify(payload),
          })),
        });
      await publish([{ ...result, transferId: first }]);
      await waitForStatus(first, status);
      await publish([
        null,
        'text',
        result,
        ...['not-a-uuid', null, 7].map((transferId) => ({
          ...result,
          transferId,
        })),
        ...(topic === KAFKA_TOPICS.WALLET_TRANSFER_RECOVERED
          ? ['REFUND_PENDING', undefined].map((unknown) => ({
              ...result,
              transferId: unconfirmed,
              status: unknown,
            }))
          : []),
        { ...result, transferId: last },
      ]);
      await waitForStatus(last, status);
      expect(await statusOf(unconfirmed)).toBe(TransferStatus.PENDING);
      if (topic === KAFKA_TOPICS.WALLET_TRANSFER_RECOVERED) {
        await publish([{ ...result, transferId: unconfirmed }]);
        await waitForStatus(unconfirmed, TransferStatus.COMPLETED);
      }
    },
    25000,
  );

  it('does not hold up an unrelated credit behind an early one', async () => {
    const early = await createTransfer();
    const debited = await createTransfer();
    await service.applyWalletResult(debited, (transfer) =>
      transfer.recordDebit(),
    );
    await send(KAFKA_TOPICS.WALLET_CREDITED, [early, debited]);
    await waitForStatus(debited, TransferStatus.COMPLETED);
    expect(await statusOf(early)).toBe(TransferStatus.COMPLETED);
    for (const transferId of [early, debited]) {
      expect(await resultEvents(transferId)).toEqual([
        OutboxEventType.TRANSFER_COMPLETED,
      ]);
    }
  }, 15000);

  it('re-evaluates a credit when the debit commits first', async () => {
    const transferId = await createTransfer();
    const persist = repository.save.bind(repository);
    const save = jest
      .spyOn(repository, 'save')
      .mockImplementationOnce(async (credit) => {
        const pending = await repository.findById(transferId);
        const debit = pending?.recordDebit();
        if (!debit) throw new Error('Expected a pending transfer');
        expect(await persist(debit)).toBe(true);
        return persist(credit);
      });
    try {
      await service.applyWalletResult(transferId, (transfer) =>
        transfer.recordCredit(),
      );
      expect(save).toHaveBeenCalledTimes(2);
    } finally {
      save.mockRestore();
    }
    expect(await statusOf(transferId)).toBe(TransferStatus.COMPLETED);
    expect(await resultEvents(transferId)).toEqual([
      OutboxEventType.TRANSFER_COMPLETED,
    ]);
  });

  it('redelivers a credit after a database error', async () => {
    // A new group starts at the latest offset until its first commit.
    const first = await createTransfer();
    await send(KAFKA_TOPICS.WALLET_CREDITED, [first]);
    await waitForStatus(first, TransferStatus.COMPLETED);

    const transferId = await createTransfer();
    const find = jest
      .spyOn(repository, 'findById')
      .mockRejectedValueOnce(new Error('Database unavailable'));
    try {
      await send(KAFKA_TOPICS.WALLET_CREDITED, [transferId]);
      await waitForStatus(transferId, TransferStatus.COMPLETED);
      expect(find.mock.calls).toEqual([[transferId], [transferId]]);
    } finally {
      find.mockRestore();
    }
    expect(await resultEvents(transferId)).toEqual([
      OutboxEventType.TRANSFER_COMPLETED,
    ]);
  }, 25000);
});
