import { readFile } from 'node:fs/promises';
import { jest } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { Transport, type MicroserviceOptions } from '@nestjs/microservices';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import type { Consumer } from 'kafkajs';
import request from 'supertest';
import {
  generateRefundTransactionId,
  KAFKA_TOPICS,
  LedgerEntryType,
  OutboxEventType,
  OutboxRetentionService,
  parseMoney,
  parseTransferId,
  parseWalletId,
} from '@app/common';
import { AppModule as TransactionModule } from '../apps/transaction-service/src/app.module';
import { SagaTimeoutService } from '../apps/transaction-service/src/application/services/saga-timeout.service';
import { AppModule as WalletModule } from '../apps/wallet-service/src/app.module';
import {
  Transfer,
  TransferStatus,
} from '../apps/transaction-service/src/domain/entities/transfer.entity';
import {
  TRANSFER_REPOSITORY,
  type TransferRepository,
} from '../apps/transaction-service/src/domain/repositories/transfer.repository';
import { WalletTransferRepository } from '../apps/wallet-service/src/infrastructure/persistence/wallet-transfer.repository';
import { WalletTransferOrmEntity } from '../apps/wallet-service/src/infrastructure/persistence/wallet-transfer.orm-entity';
import { WalletOrmEntity } from '../apps/wallet-service/src/infrastructure/persistence/wallet.orm-entity';
import { WalletLedgerEntryOrmEntity } from '../apps/wallet-service/src/infrastructure/persistence/wallet-ledger-entry.orm-entity';
import {
  WalletTransferConflict,
  WalletTransferStatus,
  type WalletTransferContext,
} from '../apps/wallet-service/src/domain/entities/wallet-transfer';
import { WalletTransferService } from '../apps/wallet-service/src/application/services/wallet-transfer.service';
import { DlqService } from '../apps/wallet-service/src/infrastructure/messaging/dlq.service';
import { OutboxPublisherService as TransactionPublisher } from '../apps/transaction-service/src/application/services/outbox-publisher.service';
import { OutboxPublisherService as WalletPublisher } from '../apps/wallet-service/src/application/services/outbox-publisher.service';
import { KafkaProducerService as TransactionProducer } from '../apps/transaction-service/src/infrastructure/messaging/kafka.producer.service';
import { KafkaProducerService as WalletProducer } from '../apps/wallet-service/src/infrastructure/messaging/kafka.producer.service';

const ENTRY_POINTS = [
  'initiate',
  'credit',
  'recover',
  'handleRefund',
  'replay',
] as const;
const DECISION_LOCK = 'SELECT%"wallet_transfers"%FOR UPDATE%';
const SAME_WALLET = { receiverWalletId: 'same as sender' };

describe('Wallet-owned timeout recovery (e2e)', () => {
  let transactionApp: INestApplication;
  let walletApp: INestApplication;
  let transactionDb: DataSource;
  let walletDb: DataSource;
  let transfers: TransferRepository;
  let wallets: WalletTransferRepository;
  let context: WalletTransferContext;
  let walletConsumer: Consumer;
  const walletGroup = `recovery-wallet-${uuidv7()}`;

  async function start(
    app: INestApplication,
    groupId: string,
  ): Promise<Consumer> {
    const server = app.connectMicroservice<MicroserviceOptions>({
      transport: Transport.KAFKA,
      options: {
        client: { brokers: [process.env['KAFKA_BROKER'] ?? 'localhost:9092'] },
        consumer: {
          groupId,
          sessionTimeout: 6000,
          heartbeatInterval: 100,
          rebalanceTimeout: 5000,
        },
      },
    });
    await app.startAllMicroservices();
    await app.init();
    const scheduler = app.get(SchedulerRegistry);
    for (const key of scheduler.getIntervals()) scheduler.deleteInterval(key);
    for (const job of scheduler.getCronJobs().values()) await job.stop();
    const [, consumer] = server.unwrap<[unknown, Consumer, unknown]>();
    return consumer;
  }

  beforeAll(async () => {
    transactionApp = (
      await Test.createTestingModule({ imports: [TransactionModule] }).compile()
    ).createNestApplication();
    walletApp = (
      await Test.createTestingModule({ imports: [WalletModule] }).compile()
    ).createNestApplication();
    await start(transactionApp, `recovery-transaction-${uuidv7()}`);
    walletConsumer = await start(walletApp, walletGroup);
    transactionDb = transactionApp.get(DataSource);
    walletDb = walletApp.get(DataSource);
    transfers = transactionApp.get<TransferRepository>(TRANSFER_REPOSITORY);
    wallets = walletApp.get(WalletTransferRepository);
  }, 60000);

  afterAll(async () => {
    await transactionApp.close();
    await walletApp.close();
  }, 30000);

  beforeEach(async () => {
    await transactionDb.query('TRUNCATE transfers, outbox CASCADE');
    await walletDb.query(
      'TRUNCATE wallet_transfers, wallet_ledger_entries, wallets, outbox, dead_letter_queue CASCADE',
    );
    context = {
      transferId: newTransferId(),
      senderWalletId: parseWalletId(uuidv7()),
      receiverWalletId: parseWalletId(uuidv7()),
      amount: parseMoney(500),
    };
    await walletDb.getRepository(WalletOrmEntity).insert([
      { walletId: context.senderWalletId, userId: uuidv7(), balance: 1000 },
      { walletId: context.receiverWalletId, userId: uuidv7(), balance: 0 },
    ]);
  });

  function newTransferId() {
    return parseTransferId(uuidv7());
  }

  async function balances() {
    const sender = await walletDb
      .getRepository(WalletOrmEntity)
      .findOneByOrFail({ walletId: context.senderWalletId });
    const receiver = await walletDb
      .getRepository(WalletOrmEntity)
      .findOneByOrFail({ walletId: context.receiverWalletId });
    return [sender.balance, receiver.balance];
  }

  async function expiredTransfer() {
    const transfer = Transfer.initiate({
      ...context,
      createdAt: new Date(Date.now() - 120_000),
      timeoutAt: new Date(Date.now() - 60_000),
    });
    await transfers.save(transfer);
    return transfer.state.transferId;
  }

  async function expireContext() {
    context = { ...context, transferId: await expiredTransfer() };
  }

  async function ledger(type: LedgerEntryType) {
    await walletDb.getRepository(WalletLedgerEntryOrmEntity).insert({
      entryId: uuidv7(),
      type,
      amount: context.amount,
      walletId:
        type === LedgerEntryType.CREDIT
          ? context.receiverWalletId
          : context.senderWalletId,
      transactionId:
        type === LedgerEntryType.REFUND
          ? generateRefundTransactionId(context.transferId)
          : context.transferId,
    });
  }

  async function waitForLock(queryPattern: string) {
    for (let attempt = 0; attempt < 250; attempt++) {
      const waiting = await walletDb.query<{ count: string }[]>(
        `SELECT count(*) FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1`,
        [queryPattern],
      );
      if (Number(waiting[0]?.count) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Operation did not reach lock: ${queryPattern}`);
  }

  async function waitFor(condition: () => Promise<boolean>) {
    const deadline = Date.now() + 10_000;
    while (!(await condition())) {
      if (Date.now() > deadline)
        throw new Error('Timed out waiting for recovery');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it('does not fail or refund an overdue transfer without wallet confirmation', async () => {
    await expireContext();
    await transfers.requestDueRecoveries(100, 60_000);
    expect((await transfers.findById(context.transferId))?.state.status).toBe(
      'PENDING',
    );
    expect(await balances()).toEqual([1000, 0]);
    const events = await transactionDb.query(
      'SELECT event_type FROM outbox WHERE event_type <> $1',
      [OutboxEventType.TRANSFER_INITIATED],
    );
    expect(events).toEqual([
      { event_type: OutboxEventType.TRANSFER_RECOVERY_REQUESTED },
    ]);
  });

  it('cancels before initiation and suppresses every late debit/credit', async () => {
    await wallets.recover(context);
    await wallets.initiate(context);
    await wallets.credit(context);
    await wallets.recover(context);
    expect(await balances()).toEqual([1000, 0]);
    expect(
      await walletDb.getRepository(WalletLedgerEntryOrmEntity).count(),
    ).toBe(0);
  });

  /** Holds an uncommitted cancellation until the competitor waits on its lock. */
  async function cancelBefore(
    compete: () => Promise<void>,
    competitorLock: string,
  ) {
    const blocker = walletDb.createQueryRunner();
    await blocker.connect();
    await blocker.query('SELECT pg_advisory_lock(38001)');
    await walletDb.query(`CREATE FUNCTION pause_test_cancellation() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.status IN ('FAILED', 'REFUND_PENDING') THEN
          PERFORM pg_advisory_xact_lock(38001);
        END IF;
        RETURN NEW;
      END $$`);
    await walletDb.query(`CREATE TRIGGER pause_test_cancellation BEFORE UPDATE ON wallet_transfers
      FOR EACH ROW EXECUTE FUNCTION pause_test_cancellation()`);
    const cancellation = wallets.cancel(context);
    let competitor: Promise<void> | undefined;
    try {
      await waitForLock('UPDATE "wallet_transfers"%');
      competitor = compete();
      await waitForLock(competitorLock);
      await blocker.query('SELECT pg_advisory_unlock(38001)');
      await Promise.all([cancellation, competitor]);
    } finally {
      await blocker.query('SELECT pg_advisory_unlock(38001)');
      await Promise.allSettled(
        competitor ? [cancellation, competitor] : [cancellation],
      );
      await blocker.release();
      await walletDb.query(
        'DROP TRIGGER pause_test_cancellation ON wallet_transfers',
      );
      await walletDb.query('DROP FUNCTION pause_test_cancellation()');
    }
  }

  it('cancellation committing first fences a concurrently waiting initiation', async () => {
    await cancelBefore(
      () => wallets.initiate(context),
      'INSERT INTO "wallet_transfers"%',
    );
    expect(await balances()).toEqual([1000, 0]);
    expect(
      await walletDb.getRepository(WalletLedgerEntryOrmEntity).count(),
    ).toBe(0);
  }, 15000);

  it('cancellation committing first fences a concurrently waiting credit', async () => {
    await wallets.initiate(context);
    await cancelBefore(() => wallets.credit(context), DECISION_LOCK);
    expect(await balances()).toEqual([500, 0]);
    await wallets.recover(context);
    expect(await balances()).toEqual([1000, 0]);
  }, 15000);

  it('initiation committing first is observed and refunded by concurrent recovery', async () => {
    const blocker = walletDb.createQueryRunner();
    await blocker.connect();
    await blocker.startTransaction();
    await blocker.manager.getRepository(WalletOrmEntity).findOneOrFail({
      where: { walletId: context.senderWalletId },
      lock: { mode: 'pessimistic_write' },
    });
    const initiation = wallets.initiate(context);
    let recovery: Promise<void> | undefined;
    try {
      await waitForLock('UPDATE "wallets"%');
      recovery = wallets.recover(context);
      await waitForLock('INSERT INTO "wallet_transfers"%');
      await blocker.commitTransaction();
      await Promise.all([initiation, recovery]);
      expect(await balances()).toEqual([1000, 0]);
      expect(
        await walletDb.getRepository(WalletLedgerEntryOrmEntity).count(),
      ).toBe(2);
    } finally {
      if (blocker.isTransactionActive) await blocker.rollbackTransaction();
      await Promise.allSettled(
        recovery ? [initiation, recovery] : [initiation],
      );
      await blocker.release();
    }
  }, 15000);

  it('credit winning the lock completes and can never be refunded', async () => {
    await wallets.initiate(context);
    await wallets.credit(context);
    await wallets.recover(context);
    await expect(wallets.refund(context)).rejects.toThrow(
      'receiver was credited',
    );
    expect(await balances()).toEqual([500, 500]);
  });

  it('cancellation winning the lock blocks credit and refunds exactly once', async () => {
    await wallets.initiate(context);
    await wallets.cancel(context);
    // Simulated crash boundary: closure committed, refund has not run.
    await wallets.credit(context);
    expect(await balances()).toEqual([500, 0]);
    await Promise.all([wallets.recover(context), wallets.recover(context)]);
    expect(await balances()).toEqual([1000, 0]);
    expect(
      await walletDb.getRepository(WalletLedgerEntryOrmEntity).count({
        where: { type: LedgerEntryType.REFUND },
      }),
    ).toBe(1);
  });

  it('serializes duplicate initiation and credit before the ledger check', async () => {
    await Promise.all([wallets.initiate(context), wallets.initiate(context)]);
    await Promise.all([wallets.credit(context), wallets.credit(context)]);
    expect(await balances()).toEqual([500, 500]);
    const events = await walletDb.query(
      'SELECT event_type FROM outbox ORDER BY created_at',
    );
    expect(events).toEqual([
      { event_type: OutboxEventType.WALLET_DEBITED },
      { event_type: OutboxEventType.WALLET_CREDITED },
    ]);
  });

  it('does not translate a ledger database fault into a business rejection', async () => {
    await walletDb.query(`CREATE FUNCTION reject_test_ledger() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        RAISE EXCEPTION 'Injected ledger outage';
      END $$`);
    await walletDb.query(`CREATE TRIGGER reject_test_ledger BEFORE INSERT ON wallet_ledger_entries
      FOR EACH ROW EXECUTE FUNCTION reject_test_ledger()`);
    try {
      await expect(
        walletApp.get(WalletTransferService).initiate({
          ...context,
          protocolVersion: 2,
          timestamp: new Date().toISOString(),
        }),
      ).rejects.toThrow('Injected ledger outage');
      expect(await balances()).toEqual([1000, 0]);
      expect(
        await walletDb.getRepository(WalletTransferOrmEntity).count(),
      ).toBe(0);
      expect(await walletDb.query('SELECT id FROM outbox')).toHaveLength(0);
    } finally {
      await walletDb.query(
        'DROP TRIGGER reject_test_ledger ON wallet_ledger_entries',
      );
      await walletDb.query('DROP FUNCTION reject_test_ledger()');
    }
  });

  it.each([LedgerEntryType.CREDIT, LedgerEntryType.REFUND])(
    'rolls back a %s database fault without reopening a cancelled credit',
    async (type) => {
      await wallets.initiate(context);
      if (type === LedgerEntryType.REFUND) await wallets.cancel(context);
      await walletDb.query(`CREATE FUNCTION reject_test_movement() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Injected movement outage'; END $$`);
      await walletDb.query(`CREATE TRIGGER reject_test_movement BEFORE INSERT ON wallet_ledger_entries
        FOR EACH ROW WHEN (NEW.type = '${type}') EXECUTE FUNCTION reject_test_movement()`);
      try {
        await expect(
          type === LedgerEntryType.CREDIT
            ? wallets.credit(context)
            : wallets.refund(context),
        ).rejects.toThrow('Injected movement outage');
        expect(await balances()).toEqual([500, 0]);
        const decision = await walletDb
          .getRepository(WalletTransferOrmEntity)
          .findOneByOrFail({ transferId: context.transferId });
        expect(decision.status).toBe(
          type === LedgerEntryType.CREDIT ? 'DEBITED' : 'REFUND_PENDING',
        );
        expect(await walletDb.query('SELECT event_type FROM outbox')).toEqual([
          { event_type: OutboxEventType.WALLET_DEBITED },
        ]);
      } finally {
        await walletDb.query(
          'DROP TRIGGER reject_test_movement ON wallet_ledger_entries',
        );
        await walletDb.query('DROP FUNCTION reject_test_movement()');
      }
      await wallets.recover(context);
      expect(await balances()).toEqual([1000, 0]);
    },
  );

  it('recovery racing a normal credit rejection refunds only once', async () => {
    await wallets.initiate(context);
    await walletDb
      .getRepository(WalletOrmEntity)
      .delete(context.receiverWalletId);
    await Promise.all([wallets.credit(context), wallets.recover(context)]);
    await walletApp.get(WalletTransferService).handleRefund({
      ...context,
      walletId: context.receiverWalletId,
      protocolVersion: 2,
      reason: 'Wallet not found',
      timestamp: new Date().toISOString(),
    });
    const sender = await walletDb
      .getRepository(WalletOrmEntity)
      .findOneByOrFail({
        walletId: context.senderWalletId,
      });
    expect(sender.balance).toBe(1000);
    expect(
      await walletDb.getRepository(WalletLedgerEntryOrmEntity).count({
        where: { type: LedgerEntryType.REFUND },
      }),
    ).toBe(1);
  });

  it('credit committing first fences a concurrently waiting recovery', async () => {
    await wallets.initiate(context);
    const blocker = walletDb.createQueryRunner();
    await blocker.connect();
    await blocker.startTransaction();
    // Block the credit's balance update after it has taken the decision lock.
    await blocker.manager.getRepository(WalletOrmEntity).findOneOrFail({
      where: { walletId: context.receiverWalletId },
      lock: { mode: 'pessimistic_write' },
    });
    const credit = wallets.credit(context);
    let recovery: Promise<void> | undefined;
    try {
      await waitForLock('UPDATE "wallets"%');
      recovery = wallets.recover(context);
      await waitForLock(DECISION_LOCK);
      await blocker.commitTransaction();
      await Promise.all([credit, recovery]);
      expect(await balances()).toEqual([500, 500]);
    } finally {
      if (blocker.isTransactionActive) await blocker.rollbackTransaction();
      await blocker.release();
      await Promise.allSettled(recovery ? [credit, recovery] : [credit]);
    }
  }, 15000);

  describe('repeated recovery failures', () => {
    const recover = (event: { timestamp: string; amount?: number }) =>
      walletApp
        .get(WalletTransferService)
        .recover({ ...context, ...event, protocolVersion: 2 });
    const deadLetters = () =>
      walletDb.query<
        {
          id: string;
          attempt_count: number;
          status: string;
          processed_at: Date | null;
          created_at: Date;
          error_message: string;
          original_payload: { timestamp: string; transferId?: string | null };
        }[]
      >('SELECT * FROM dead_letter_queue');

    beforeEach(async () => {
      await ledger(LedgerEntryType.DEBIT);
      await ledger(LedgerEntryType.CREDIT);
      await ledger(LedgerEntryType.REFUND);
    });

    it('rolls back every retry and records them in one entry', async () => {
      await recover({ timestamp: '2026-01-01T00:00:00.000Z' });
      const [first] = await deadLetters();
      await recover({ timestamp: '2026-01-01T00:00:10.000Z' });
      expect(await deadLetters()).toEqual([
        {
          ...first,
          attempt_count: 2,
          original_payload: {
            ...first?.original_payload,
            timestamp: '2026-01-01T00:00:10.000Z',
          },
        },
      ]);
      expect(
        await walletDb.getRepository(WalletTransferOrmEntity).count(),
      ).toBe(0);
      expect(await balances()).toEqual([1000, 0]);
    });

    it('counts every concurrent retry', async () => {
      await Promise.all(
        Array.from({ length: 5 }, (_, second) =>
          recover({ timestamp: `2026-01-01T00:00:0${String(second)}.000Z` }),
        ),
      );
      const entries = await deadLetters();
      expect(entries.map((entry) => entry.attempt_count)).toEqual([5]);
    });

    it('keeps a new failure reason separate for the exact same request', async () => {
      const event = { timestamp: '2026-01-01T00:00:00.000Z' };
      await recover(event);
      await walletDb.query(
        'UPDATE wallet_ledger_entries SET amount = amount + 1',
      );
      await recover(event);
      const entries = await deadLetters();
      expect(new Set(entries.map(({ id }) => id)).size).toBe(2);
      expect(entries.map(({ error_message }) => error_message).sort()).toEqual([
        'Contradictory legacy ledger history',
        'Ledger amount conflicts with transfer',
      ]);
    });

    it('leaves a newer recovery pending when a stale replay fails', async () => {
      await recover({ timestamp: '2026-01-01T00:00:10.000Z' });
      const [entry] = await deadLetters();
      if (!entry) throw new Error('Expected a recovery failure');
      // Replay uses the root module's provider, not KafkaModule's instance.
      const dlq = walletApp
        .select(WalletModule)
        .get(DlqService, { strict: true });
      const read = dlq.getById.bind(dlq);
      const spy = jest
        .spyOn(dlq, 'getById')
        .mockImplementationOnce(async (id) => {
          const snapshot = await read(id);
          await recover({ timestamp: '2026-01-01T00:00:00.000Z' });
          return snapshot;
        });
      const server = walletApp.getHttpServer();
      const replay = () =>
        request(server).post(`/admin/dlq/${entry.id}/replay`).expect(200);
      try {
        expect((await replay()).body).toMatchObject({
          success: false,
          message: expect.stringContaining('Unsupported topic'),
        });
        expect(spy).toHaveBeenCalledWith(entry.id);
        expect(await deadLetters()).toMatchObject([
          { id: entry.id, attempt_count: 2, status: 'PENDING' },
        ]);
      } finally {
        spy.mockRestore();
      }
      const pending = await request(server)
        .get('/admin/dlq?status=PENDING')
        .expect(200);
      expect(pending.body).toMatchObject([{ id: entry.id, attemptCount: 2 }]);
      await replay();
      expect(await deadLetters()).toMatchObject([
        { id: entry.id, attempt_count: 2, status: 'FAILED' },
      ]);
    });

    it('keeps other content and topics separate', async () => {
      const timestamp = '2026-01-01T00:00:00.000Z';
      await recover({ timestamp });
      await recover({ timestamp, amount: 2 ** 53 });
      await recover({ timestamp, amount: 2 ** 53 + 2 });
      const event = { ...context, timestamp };
      await walletApp.get(WalletTransferService).initiate(event);
      await walletApp.get(WalletTransferService).initiate(event);
      const entries = await deadLetters();
      expect(entries.map((entry) => entry.attempt_count)).toEqual([
        1, 1, 1, 1, 1,
      ]);
    });

    it.each([undefined, null])(
      'groups retries with transfer ID %s apart from other malformed ones',
      async (transferId) => {
        const service = walletApp.get(WalletTransferService);
        const send = (id: unknown) =>
          service.recover({ protocolVersion: 2, transferId: id } as never);
        await send(transferId);
        await send(transferId);
        await send(transferId === null ? undefined : null);
        const entries = await deadLetters();
        expect(entries).toHaveLength(2);
        for (const entry of entries) {
          expect(entry.attempt_count).toBe(
            entry.original_payload.transferId === transferId ? 2 : 1,
          );
        }
      },
    );

    it.each([{}, { transferId: 'invalid' }])(
      'preserves distinct malformed evidence for %j',
      async (identity) => {
        const send = (
          transactionId: string,
          metadata: object,
          timestamp: string,
        ) =>
          walletApp.get(WalletTransferService).recover({
            protocolVersion: 2,
            ...identity,
            transactionId,
            metadata,
            timestamp,
          } as never);
        await send('a', { x: 1, timestamp: 2 }, 'first');
        await send('a', { timestamp: 2, x: 1 }, 'second');
        await send('b', { x: 1, timestamp: 2 }, 'third');
        await send('a', { x: 1, timestamp: 3 }, 'fourth');
        const entries = await deadLetters();
        expect(entries).toHaveLength(3);
        expect(entries).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              attempt_count: 2,
              original_payload: expect.objectContaining({
                transactionId: 'a',
                timestamp: 'second',
              }),
            }),
            expect.objectContaining({
              attempt_count: 1,
              original_payload: expect.objectContaining({ transactionId: 'b' }),
            }),
            expect.objectContaining({
              attempt_count: 1,
              original_payload: expect.objectContaining({
                metadata: { x: 1, timestamp: 3 },
              }),
            }),
          ]),
        );
      },
    );

    it('groups reordered malformed wallet IDs under a valid transfer ID', async () => {
      const service = walletApp.get(WalletTransferService);
      for (const senderWalletId of [
        { a: 1, b: 2 },
        { b: 2, a: 1 },
      ]) {
        await service.recover({
          ...context,
          protocolVersion: 2,
          senderWalletId,
          timestamp: new Date().toISOString(),
        } as never);
      }
      expect(await deadLetters()).toMatchObject([{ attempt_count: 2 }]);
    });

    it('keeps tombstones separate from timestamp-only recovery requests', async () => {
      const service = walletApp.get(WalletTransferService);
      for (const event of [null, { timestamp: 'first' }, null]) {
        await service.recover(event as never);
      }
      const entries = await deadLetters();
      expect(entries).toHaveLength(2);
      expect(
        entries.find((e) => e.original_payload.timestamp === 'first'),
      ).toMatchObject({ attempt_count: 1 });
      expect(
        entries.find((e) => e.attempt_count === 2)?.original_payload,
      ).toEqual({});
    });

    it('reopens a closed entry when the failure returns', async () => {
      await recover({ timestamp: '2026-01-01T00:00:00.000Z' });
      await walletDb.query(
        "UPDATE dead_letter_queue SET status = 'PROCESSED', processed_at = now()",
      );
      await recover({ timestamp: '2026-01-01T00:00:10.000Z' });
      expect(await deadLetters()).toMatchObject([
        { status: 'PENDING', processed_at: null, attempt_count: 2 },
      ]);
    });

    it('fails for redelivery when the entry cannot be saved', async () => {
      await walletDb.query(`CREATE FUNCTION reject_test_dlq() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Injected DLQ outage'; END $$`);
      await walletDb.query(`CREATE TRIGGER reject_test_dlq BEFORE INSERT ON dead_letter_queue
        FOR EACH ROW EXECUTE FUNCTION reject_test_dlq()`);
      try {
        await expect(
          recover({ timestamp: '2026-01-01T00:00:00.000Z' }),
        ).rejects.toThrow('Injected DLQ outage');
      } finally {
        await walletDb.query(
          'DROP TRIGGER reject_test_dlq ON dead_letter_queue',
        );
        await walletDb.query('DROP FUNCTION reject_test_dlq()');
      }
    });
  });

  it('does not commit a placeholder for a missing-decision continuation', async () => {
    await expect(wallets.credit(context)).rejects.toThrow(
      'Missing wallet transfer decision',
    );
    expect(await walletDb.getRepository(WalletTransferOrmEntity).count()).toBe(
      0,
    );
  });

  it('rejects changed immutable context without moving money', async () => {
    await wallets.initiate(context);
    await expect(
      wallets.credit({ ...context, amount: parseMoney(100) }),
    ).rejects.toBeInstanceOf(WalletTransferConflict);
    expect(await balances()).toEqual([500, 0]);
  });

  it.each([
    [[], 'FAILED'],
    [[LedgerEntryType.DEBIT], 'FAILED'],
    [[LedgerEntryType.DEBIT, LedgerEntryType.CREDIT], 'COMPLETED'],
    [[LedgerEntryType.DEBIT, LedgerEntryType.REFUND], 'FAILED'],
  ])('recovers consistent legacy evidence %j as %s', async (types, status) => {
    for (const type of types) await ledger(type);
    await wallets.recover(context);
    expect(
      (
        await walletDb.getRepository(WalletTransferOrmEntity).findOneByOrFail({
          transferId: context.transferId,
        })
      ).status,
    ).toBe(status);
  });

  it('quarantines legacy initiation and refuses legacy DLQ replay', async () => {
    const service = walletApp.get(WalletTransferService);
    await service.initiate({ ...context, timestamp: new Date().toISOString() });
    await expect(
      service.refund({
        ...context,
        walletId: context.receiverWalletId,
        reason: 'Old timeout',
        timestamp: new Date().toISOString(),
      }),
    ).rejects.toThrow('Legacy monetary message');
    expect(await balances()).toEqual([1000, 0]);
    expect(await walletDb.getRepository(WalletTransferOrmEntity).count()).toBe(
      0,
    );
    expect(
      await walletDb.query('SELECT id FROM dead_letter_queue'),
    ).toHaveLength(1);
  });

  /** Delivers unchecked input the way Kafka or an HTTP replay would. */
  async function deliver(
    entry: (typeof ENTRY_POINTS)[number],
    input: Record<keyof WalletTransferContext, unknown>,
  ) {
    const service = walletApp.get(WalletTransferService);
    const walletId =
      entry === 'credit' ? input.senderWalletId : input.receiverWalletId;
    const event = {
      ...input,
      walletId,
      protocolVersion: 2,
      reason: 'Wallet not found',
      timestamp: new Date().toISOString(),
    } as never;
    if (entry !== 'replay') return service[entry](event);
    const id = uuidv7();
    await walletDb.query(
      `INSERT INTO dead_letter_queue
         (id, original_topic, original_payload, error_message, attempt_count, status, created_at)
       VALUES ($1, $2, $3, 'Refund failed', 3, 'PENDING', now())`,
      [id, KAFKA_TOPICS.WALLET_CREDIT_FAILED, JSON.stringify(event)],
    );
    const { body } = await request(walletApp.getHttpServer())
      .post(`/admin/dlq/${id}/replay`)
      .expect(200);
    return body.message as string;
  }

  it.each(ENTRY_POINTS)('%s accepts uppercase UUIDs', async (entry) => {
    if (entry !== 'initiate') await wallets.initiate(context);
    if (entry === 'handleRefund' || entry === 'replay')
      await wallets.cancel(context);
    await deliver(entry, {
      transferId: context.transferId.toUpperCase(),
      senderWalletId: context.senderWalletId.toUpperCase(),
      receiverWalletId: context.receiverWalletId.toUpperCase(),
      amount: context.amount,
    });
    expect(await balances()).toEqual(
      { initiate: [500, 0], credit: [500, 500] }[entry as string] ?? [1000, 0],
    );
    expect(
      await walletDb.query('SELECT status FROM dead_letter_queue'),
    ).toEqual(entry === 'replay' ? [{ status: 'PROCESSED' }] : []);
    const events = await walletDb.query<
      { aggregate_id: string; payload: { transferId: string } }[]
    >('SELECT aggregate_id, payload FROM outbox');
    for (const event of events) {
      expect(event.aggregate_id).toBe(context.transferId);
      expect(event.payload.transferId).toBe(context.transferId);
    }
  });

  it.each(
    ENTRY_POINTS.flatMap((entry) =>
      [
        { transferId: 'not-a-uuid' },
        { senderWalletId: 7 },
        { receiverWalletId: null },
        { amount: 2 ** 53 },
        SAME_WALLET,
      ].map((invalid) => [entry, invalid] as const),
    ),
  )('%s refuses %j without moving money', async (entry, invalid) => {
    const reply = await deliver(entry, {
      ...context,
      ...(invalid === SAME_WALLET
        ? { receiverWalletId: context.senderWalletId.toUpperCase() }
        : invalid),
    });
    if (entry === 'replay') expect(reply).toMatch(/must be (a|different)/);
    expect(await balances()).toEqual([1000, 0]);
    expect(await walletDb.getRepository(WalletTransferOrmEntity).count()).toBe(
      0,
    );
    expect(await walletDb.query('SELECT id FROM outbox')).toHaveLength(0);
    const deadLetters = await walletDb.query(
      'SELECT status, error_message FROM dead_letter_queue',
    );
    expect(deadLetters).toEqual([
      entry === 'replay'
        ? { status: 'FAILED', error_message: 'Refund failed' }
        : {
            status: 'PENDING',
            error_message: expect.stringMatching(/must be (a|different)/),
          },
    ]);
  });

  it.each(['initiate', 'credit', 'recover', 'handleRefund'] as const)(
    '%s quarantines an empty message',
    async (entry) => {
      await walletApp.get(WalletTransferService)[entry](null as never);
      expect(
        await walletDb.query('SELECT original_payload FROM dead_letter_queue'),
      ).toEqual([{ original_payload: {} }]);
    },
  );

  it('processes a valid message queued behind a malformed one', async () => {
    const event = {
      ...context,
      protocolVersion: 2,
      timestamp: new Date().toISOString(),
    };
    const producer = transactionApp.get(TransactionProducer);
    for (const amount of [2 ** 53, context.amount])
      await producer.publish(
        KAFKA_TOPICS.TRANSFER_INITIATED,
        context.transferId,
        { ...event, amount },
      );
    await waitFor(async () => (await balances())[0] === 500);
    expect(
      await walletDb.query(
        `SELECT id FROM dead_letter_queue
         WHERE original_payload->>'transferId' = $1`,
        [context.transferId],
      ),
    ).toHaveLength(1);
  }, 20000);

  it('claims other due transfers alongside an old row with an unsafe amount', async () => {
    const old = await expiredTransfer();
    await expireContext();
    await transactionDb.query(
      'UPDATE transfers SET amount = 9007199254740993 WHERE transfer_id = $1',
      [old],
    );
    expect(await transfers.requestDueRecoveries(100, 60_000)).toBe(2);
  });

  it('creates the ledger index with the maintenance SQL and keeps it on schema sync', async () => {
    const script = await readFile('docker/timeout-recovery-schema.sql', 'utf8');
    const walletSql = script
      .split('\\connect :wallet_database')[1]
      ?.replace(':"wallet_role"', 'CURRENT_USER');
    if (!walletSql) throw new Error('Wallet section missing from script');
    const indexes = () =>
      walletDb.query<{ indexdef: string }[]>(
        `SELECT indexdef FROM pg_indexes
         WHERE indexname = 'wallet_ledger_transaction_id_idx'`,
      );
    const expected = [
      {
        indexdef: expect.stringMatching(
          /^CREATE INDEX .*wallet_ledger_entries .*\(transaction_id\)$/,
        ),
      },
    ];
    await walletDb.query('DROP INDEX wallet_ledger_transaction_id_idx');
    try {
      await walletDb.query(walletSql);
      expect(await indexes()).toEqual(expected);
    } finally {
      await walletDb.synchronize();
    }
    expect(await indexes()).toEqual(expected);
  });

  it.each(['transaction', 'wallet'])(
    'prunes only expired, unlocked publications in bounded batches (%s)',
    async (service) => {
      const app = service === 'transaction' ? transactionApp : walletApp;
      const db = app.get(DataSource);
      expect(app.get(OutboxRetentionService)).toBeDefined();
      const config = new ConfigService({ OUTBOX_RETENTION_DAYS: '7' });
      const cleanup = new OutboxRetentionService(db, config);
      const replica = new OutboxRetentionService(db, config);
      await db.query(`
        INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload, created_at, published_at)
        SELECT gen_random_uuid(), 'test', gen_random_uuid(), n::text, '{}',
               now() - interval '30 days',
               CASE WHEN n = 0 THEN NULL WHEN n = 1 THEN now() - interval '6 days'
                    ELSE now() - interval '8 days' + n * interval '1 second' END
        FROM generate_series(0, 3002) n`);
      const remaining = () =>
        db.query<{ event_type: string }[]>(
          'SELECT event_type FROM outbox ORDER BY event_type::int',
        );
      const blocker = db.createQueryRunner();
      await blocker.startTransaction();
      try {
        await blocker.query(
          "SELECT id FROM outbox WHERE event_type = '2' FOR UPDATE",
        );
        await cleanup.prune();
        const rows = await remaining();
        expect(rows).toHaveLength(2003);
        expect(rows.slice(0, 4).map((row) => row.event_type)).toEqual([
          '0',
          '1',
          '2',
          '1003',
        ]);
        await Promise.all([cleanup.prune(), replica.prune()]);
        expect(await remaining()).toEqual([
          { event_type: '0' },
          { event_type: '1' },
          { event_type: '2' },
        ]);
      } finally {
        await blocker.rollbackTransaction();
        await blocker.release();
      }
      await cleanup.prune();
      expect(await remaining()).toEqual([
        { event_type: '0' },
        { event_type: '1' },
      ]);
      await db.query('TRUNCATE outbox');
    },
  );

  it('persists capped recovery delays from each claim and stops on settlement', async () => {
    await expireContext();
    const scheduler = transactionApp.get(SagaTimeoutService);
    const delays = [10, 20, 40, 80, 160, 300, 300];
    for (const [index, seconds] of delays.entries()) {
      if (index > 0) {
        await transactionDb.query(
          "UPDATE transfers SET next_recovery_at = now() - interval '1 second'",
        );
      }
      await scheduler.handleStuckTransfers();
      await scheduler.handleStuckTransfers();
      const rows = await transactionDb.query(
        `SELECT recovery_attempts, next_recovery_at - max(o.created_at) = $1::int * interval '1 second' AS correct_delay,
                count(*)::int AS requests
         FROM transfers t JOIN outbox o ON o.aggregate_id = t.transfer_id
         WHERE o.event_type = $2 GROUP BY recovery_attempts, next_recovery_at`,
        [seconds, OutboxEventType.TRANSFER_RECOVERY_REQUESTED],
      );
      expect(rows).toEqual([
        {
          recovery_attempts: index + 1,
          correct_delay: true,
          requests: index + 1,
        },
      ]);
    }
    const transfer = await transfers.findById(context.transferId);
    const completed = transfer?.recordCredit();
    if (!completed) throw new Error('Expected credit to settle the transfer');
    await transfers.save(completed);
    await transactionDb.query(
      "UPDATE transfers SET next_recovery_at = now() - interval '1 second'",
    );
    expect(await transfers.requestDueRecoveries(100, 10_000)).toBe(0);
  });

  it('claims old deadlines once per interval across concurrent schedulers without starvation', async () => {
    await expireContext();
    await expiredTransfer();
    const claims = await Promise.all([
      transfers.requestDueRecoveries(1, 60_000),
      transfers.requestDueRecoveries(1, 60_000),
    ]);
    expect(claims.reduce((a, b) => a + b, 0)).toBe(2);
    expect(await transfers.requestDueRecoveries(100, 60_000)).toBe(0);
    expect(
      await transactionDb.query('SELECT id FROM outbox WHERE event_type = $1', [
        OutboxEventType.TRANSFER_RECOVERY_REQUESTED,
      ]),
    ).toHaveLength(2);
    // Simulate the next retry interval while the first two remain unresolved.
    await transactionDb.query(
      `UPDATE transfers SET next_recovery_at = clock_timestamp() - interval '1 second'`,
    );
    const newcomer = await expiredTransfer();
    expect(await transfers.requestDueRecoveries(1, 60_000)).toBe(1);
    const [newRequest] = await transactionDb.query<{ aggregate_id: string }[]>(
      'SELECT aggregate_id FROM outbox WHERE event_type = $1 ORDER BY created_at DESC LIMIT 1',
      [OutboxEventType.TRANSFER_RECOVERY_REQUESTED],
    );
    expect(newRequest?.aggregate_id).toBe(newcomer);
    expect(await transfers.requestDueRecoveries(1, 60_000)).toBe(1);
    expect(await transfers.requestDueRecoveries(1, 60_000)).toBe(1);
    expect(await transfers.requestDueRecoveries(1, 60_000)).toBe(0);
  });

  it('rolls back the scheduling claim when its outbox insert fails', async () => {
    await expireContext();
    await transactionDb.query(`CREATE FUNCTION reject_test_recovery() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        RAISE EXCEPTION 'Injected outbox outage';
      END $$`);
    await transactionDb.query(`CREATE TRIGGER reject_test_recovery BEFORE INSERT ON outbox
      FOR EACH ROW EXECUTE FUNCTION reject_test_recovery()`);
    try {
      await expect(transfers.requestDueRecoveries(100, 60_000)).rejects.toThrow(
        'Injected outbox outage',
      );
      const rows = await transactionDb.query<
        { next_recovery_at: Date | null; recovery_attempts: number }[]
      >(
        'SELECT next_recovery_at, recovery_attempts FROM transfers WHERE transfer_id = $1',
        [context.transferId],
      );
      expect(rows[0]?.next_recovery_at).toBeNull();
      expect(rows[0]?.recovery_attempts).toBe(0);
    } finally {
      await transactionDb.query('DROP TRIGGER reject_test_recovery ON outbox');
      await transactionDb.query('DROP FUNCTION reject_test_recovery()');
    }
    expect(await transfers.requestDueRecoveries(100, 60_000)).toBe(1);
  });

  it('awaits broker confirmation and retains an outbox row after rejection in both services', async () => {
    await expireContext();
    await wallets.initiate(context);
    for (const [db, publisher, producer] of [
      [
        transactionDb,
        transactionApp.get(TransactionPublisher),
        transactionApp.get(TransactionProducer),
      ],
      [walletDb, walletApp.get(WalletPublisher), walletApp.get(WalletProducer)],
    ] as const) {
      const batches = jest.spyOn(db, 'transaction');
      const send = jest
        .spyOn(producer, 'publish')
        .mockRejectedValueOnce(new Error('Broker down'));
      try {
        await publisher.processOutbox();
        expect(
          await db.query('SELECT id FROM outbox WHERE published_at IS NULL'),
        ).toHaveLength(1);
        let confirm: () => void = () => {
          throw new Error('Publish has not started');
        };
        let started: () => void = () => {
          throw new Error('Wait has not been initialized');
        };
        const publishing = new Promise<void>((resolve) => {
          started = resolve;
        });
        send.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              confirm = resolve;
              started();
            }),
        );
        const pending = publisher.processOutbox();
        await publishing;
        await Promise.all(
          Array.from({ length: 30 }, () => publisher.processOutbox()),
        );
        expect(batches).toHaveBeenCalledTimes(2);
        expect(
          await db.query('SELECT id FROM outbox WHERE published_at IS NULL'),
        ).toHaveLength(1);
        confirm();
        await pending;
        expect(
          await db.query('SELECT id FROM outbox WHERE published_at IS NULL'),
        ).toHaveLength(0);
      } finally {
        send.mockRestore();
        batches.mockRestore();
      }
    }
  });

  it('recovers an already credited wallet through Kafka and ignores a legacy failure', async () => {
    await expireContext();
    await wallets.initiate(context);
    await wallets.credit(context);
    await transactionApp
      .get(TransactionProducer)
      .publish(KAFKA_TOPICS.WALLET_DEBIT_FAILED, context.transferId, {
        transferId: context.transferId,
        reason: 'Old duplicate error',
      });
    await transfers.requestDueRecoveries(100, 60_000);
    await transactionApp.get(TransactionPublisher).processOutbox();
    const deadline = Date.now() + 10_000;
    while (
      (await transfers.findById(context.transferId))?.state.status !==
      TransferStatus.COMPLETED
    ) {
      if (Date.now() > deadline)
        throw new Error('Recovery did not settle through Kafka');
      await walletApp.get(WalletPublisher).processOutbox();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await balances()).toEqual([500, 500]);
    expect(
      await walletDb.getRepository(WalletLedgerEntryOrmEntity).count({
        where: { type: LedgerEntryType.REFUND },
      }),
    ).toBe(0);
  }, 20000);

  it('redelivers after a wallet database error while unrelated recovery progresses', async () => {
    const producer = transactionApp.get(TransactionProducer);
    const marker = { ...context, transferId: newTransferId() };
    await wallets.cancel(marker);
    const original = wallets.initiate.bind(wallets);
    const seen = jest.spyOn(wallets, 'initiate');
    try {
      await producer.publish(
        KAFKA_TOPICS.TRANSFER_INITIATED,
        marker.transferId,
        {
          ...marker,
          protocolVersion: 2,
          timestamp: new Date().toISOString(),
        },
      );
      await waitFor(() =>
        Promise.resolve(
          seen.mock.calls.some(
            ([event]) => event.transferId === marker.transferId,
          ),
        ),
      );
      let fail = true;
      seen.mockImplementation(async (event) => {
        if (event.transferId === context.transferId && fail) {
          fail = false;
          throw new Error('Injected wallet database outage');
        }
        await original(event);
      });
      const unrelated = { ...context, transferId: newTransferId() };
      await producer.publish(
        KAFKA_TOPICS.TRANSFER_INITIATED,
        context.transferId,
        {
          ...context,
          protocolVersion: 2,
          timestamp: new Date().toISOString(),
        },
      );
      await producer.publish(
        KAFKA_TOPICS.TRANSFER_RECOVERY_REQUESTED,
        unrelated.transferId,
        {
          ...unrelated,
          protocolVersion: 2,
          timestamp: new Date().toISOString(),
        },
      );
      await waitFor(
        async () =>
          (
            await walletDb
              .getRepository(WalletTransferOrmEntity)
              .findOneBy({ transferId: context.transferId })
          )?.status === WalletTransferStatus.DEBITED &&
          (
            await walletDb
              .getRepository(WalletTransferOrmEntity)
              .findOneBy({ transferId: unrelated.transferId })
          )?.status === WalletTransferStatus.FAILED,
      );
      expect(
        seen.mock.calls.filter(
          ([event]) => event.transferId === context.transferId,
        ),
      ).toHaveLength(2);
    } finally {
      seen.mockRestore();
    }
  }, 25000);

  it('restarts after refund commit and broker acceptance without losing recovery or refunding twice', async () => {
    await expireContext();
    await wallets.initiate(context);
    const producer = transactionApp.get(TransactionProducer);
    const marker = { ...context, transferId: newTransferId() };
    await producer.publish(
      KAFKA_TOPICS.TRANSFER_RECOVERY_REQUESTED,
      marker.transferId,
      {
        ...marker,
        protocolVersion: 2,
        timestamp: new Date().toISOString(),
      },
    );
    await waitFor(
      async () =>
        (
          await walletDb
            .getRepository(WalletTransferOrmEntity)
            .findOneBy({ transferId: marker.transferId })
        )?.status === WalletTransferStatus.FAILED,
    );

    const service = walletApp.get(WalletTransferService);
    const original = service.recover.bind(service);
    const delivery = jest
      .spyOn(service, 'recover')
      .mockImplementationOnce(async (event) => {
        await original(event);
        walletConsumer.pause([
          { topic: KAFKA_TOPICS.TRANSFER_RECOVERY_REQUESTED, partitions: [0] },
        ]);
        throw new Error('Crash before recovery offset acknowledgement');
      });
    await producer.publish(
      KAFKA_TOPICS.TRANSFER_RECOVERY_REQUESTED,
      context.transferId,
      {
        ...context,
        protocolVersion: 2,
        timestamp: new Date().toISOString(),
      },
    );
    await waitFor(() =>
      Promise.resolve(
        walletConsumer
          .paused()
          .some(
            (entry) => entry.topic === KAFKA_TOPICS.TRANSFER_RECOVERY_REQUESTED,
          ),
      ),
    );
    expect(
      delivery.mock.calls.filter(
        ([event]) => event.transferId === context.transferId,
      ),
    ).toHaveLength(1);

    await walletDb.query(`CREATE FUNCTION reject_test_publication() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Crash after broker acceptance'; END $$`);
    await walletDb.query(`CREATE TRIGGER reject_test_publication BEFORE UPDATE ON outbox
      FOR EACH ROW EXECUTE FUNCTION reject_test_publication()`);
    try {
      await expect(
        walletApp.get(WalletPublisher).processOutbox(),
      ).rejects.toThrow('Crash after broker acceptance');
      expect(
        (
          await walletDb.query(
            'SELECT id FROM outbox WHERE published_at IS NULL',
          )
        ).length,
      ).toBeGreaterThan(0);
    } finally {
      await walletDb.query('DROP TRIGGER reject_test_publication ON outbox');
      await walletDb.query('DROP FUNCTION reject_test_publication()');
      delivery.mockRestore();
    }
    await walletApp.close();
    walletApp = (
      await Test.createTestingModule({ imports: [WalletModule] }).compile()
    ).createNestApplication();
    const replay = jest.spyOn(walletApp.get(WalletTransferService), 'recover');
    walletConsumer = await start(walletApp, walletGroup);
    walletDb = walletApp.get(DataSource);
    wallets = walletApp.get(WalletTransferRepository);
    try {
      await waitFor(() =>
        Promise.resolve(
          replay.mock.calls.some(
            ([event]) => event.transferId === context.transferId,
          ),
        ),
      );
      await waitFor(
        async () =>
          (
            await walletDb.query(
              'SELECT id FROM outbox WHERE aggregate_id = $1 AND event_type = $2',
              [context.transferId, OutboxEventType.WALLET_TRANSFER_RECOVERED],
            )
          ).length >= 2,
      );
      await walletApp.get(WalletPublisher).processOutbox();
      await waitFor(
        async () =>
          (await transfers.findById(context.transferId))?.state.status ===
          TransferStatus.FAILED,
      );
      expect(await balances()).toEqual([1000, 0]);
      expect(
        await walletDb.getRepository(WalletLedgerEntryOrmEntity).count({
          where: { type: LedgerEntryType.REFUND },
        }),
      ).toBe(1);
      expect(
        await transactionDb.query(
          'SELECT id FROM outbox WHERE aggregate_id = $1 AND event_type = $2',
          [context.transferId, OutboxEventType.TRANSFER_FAILED],
        ),
      ).toHaveLength(1);
    } finally {
      replay.mockRestore();
    }
  }, 40000);
});
