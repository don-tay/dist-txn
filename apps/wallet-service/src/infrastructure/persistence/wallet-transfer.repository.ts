import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager, In } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import {
  generateRefundTransactionId,
  LedgerEntryType,
  OutboxAggregateType,
  OutboxEventType,
} from '@app/common';
import {
  RefundResult,
  WalletTransferConflict,
  type WalletTransferContext,
  WalletTransferStatus as Status,
} from '../../domain/entities/wallet-transfer';
import { WalletTransferOrmEntity } from './wallet-transfer.orm-entity';
import { WalletOrmEntity } from './wallet.orm-entity';
import { WalletLedgerEntryOrmEntity } from './wallet-ledger-entry.orm-entity';
import { OutboxOrmEntity } from './outbox.orm-entity';

type Bootstrap = 'initiate' | 'recover' | 'existing';

/**
 * Every monetary message and DLQ replay takes this transfer lock before touching
 * a wallet. No network calls happen while the decision lock is held.
 */
@Injectable()
export class WalletTransferRepository {
  constructor(private readonly dataSource: DataSource) {}

  async initiate(context: WalletTransferContext): Promise<void> {
    await this.locked(context, 'initiate', async (manager, transfer) => {
      if (transfer.status !== Status.PENDING) return;
      const moved = await this.move(manager, transfer, LedgerEntryType.DEBIT);
      if (!moved) {
        transfer.status = Status.FAILED;
        const sender = await manager.getRepository(WalletOrmEntity).findOneBy({
          walletId: transfer.senderWalletId,
        });
        transfer.failureReason = sender
          ? 'Insufficient balance'
          : 'Wallet not found: sender';
        await this.emit(
          manager,
          transfer,
          OutboxEventType.WALLET_DEBIT_FAILED,
          {
            walletId: transfer.senderWalletId,
            reason: transfer.failureReason,
          },
        );
      } else {
        transfer.status = Status.DEBITED;
        await this.emit(manager, transfer, OutboxEventType.WALLET_DEBITED, {
          walletId: transfer.senderWalletId,
          receiverWalletId: transfer.receiverWalletId,
          amount: transfer.amount,
        });
      }
    });
  }

  async credit(context: WalletTransferContext): Promise<void> {
    await this.locked(context, 'existing', async (manager, transfer) => {
      if (transfer.status !== Status.DEBITED) return;
      if (await this.move(manager, transfer, LedgerEntryType.CREDIT)) {
        transfer.status = Status.COMPLETED;
        await this.emit(manager, transfer, OutboxEventType.WALLET_CREDITED, {
          walletId: transfer.receiverWalletId,
          amount: transfer.amount,
        });
      } else {
        transfer.status = Status.REFUND_PENDING;
        transfer.failureReason = 'Wallet not found: receiver';
        await this.emit(
          manager,
          transfer,
          OutboxEventType.WALLET_CREDIT_FAILED,
          {
            walletId: transfer.receiverWalletId,
            senderWalletId: transfer.senderWalletId,
            amount: transfer.amount,
            reason: transfer.failureReason,
          },
        );
      }
    });
  }

  /** Close credit durably even if the subsequent refund transaction fails. */
  async cancel(context: WalletTransferContext): Promise<void> {
    await this.locked(context, 'recover', (_manager, transfer) => {
      if (transfer.status === Status.PENDING) {
        transfer.status = Status.FAILED;
        transfer.failureReason = 'Saga timeout: cancelled before debit';
      } else if (transfer.status === Status.DEBITED) {
        transfer.status = Status.REFUND_PENDING;
        transfer.failureReason = 'Saga timeout: cancelled before credit';
      }
    });
  }

  async refund(context: WalletTransferContext): Promise<RefundResult> {
    return this.locked(context, 'existing', async (manager, transfer) => {
      // Recheck ledger evidence as well as the decision: never mint money from
      // a credit-failed payload, including when replaying old DLQ entries.
      const evidence = await this.evidence(manager, transfer);
      if (transfer.status === Status.COMPLETED || evidence.credit) {
        throw new WalletTransferConflict(
          'Refusing refund: receiver was credited',
        );
      }
      if (transfer.status === Status.FAILED) {
        if (evidence.debit && !evidence.refund) {
          throw new WalletTransferConflict(
            'Failed decision has an unrefunded debit',
          );
        }
        return evidence.refund
          ? RefundResult.ALREADY_REFUNDED
          : RefundResult.NO_DEBIT;
      }
      if (transfer.status !== Status.REFUND_PENDING || !evidence.debit) {
        throw new WalletTransferConflict(
          'Refund requires a closed credit and committed debit',
        );
      }
      if (!(await this.move(manager, transfer, LedgerEntryType.REFUND))) {
        throw new Error('Wallet not found: sender for refund');
      }
      transfer.status = Status.FAILED;
      await this.emit(manager, transfer, OutboxEventType.WALLET_REFUNDED, {
        walletId: transfer.senderWalletId,
        amount: transfer.amount,
      });
      return RefundResult.REFUNDED;
    });
  }

  async recover(context: WalletTransferContext): Promise<void> {
    await this.cancel(context);
    const status = await this.dataSource
      .getRepository(WalletTransferOrmEntity)
      .findOneByOrFail({ transferId: context.transferId });
    if (status.status === Status.REFUND_PENDING) await this.refund(context);
    await this.locked(context, 'existing', async (manager, transfer) => {
      if (
        transfer.status !== Status.COMPLETED &&
        transfer.status !== Status.FAILED
      ) {
        throw new WalletTransferConflict(
          'Recovery has no confirmed terminal outcome',
        );
      }
      await this.emit(
        manager,
        transfer,
        OutboxEventType.WALLET_TRANSFER_RECOVERED,
        {
          status: transfer.status,
          reason: transfer.failureReason,
        },
      );
    });
  }

  private async locked<T>(
    context: WalletTransferContext,
    bootstrap: Bootstrap,
    apply: (
      manager: EntityManager,
      transfer: WalletTransferOrmEntity,
    ) => Promise<T> | T,
  ): Promise<T> {
    if (
      context.senderWalletId === context.receiverWalletId ||
      !Number.isSafeInteger(context.amount) ||
      context.amount <= 0
    )
      throw new WalletTransferConflict('Invalid transfer context');
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(WalletTransferOrmEntity);
      const inserted = await repo
        .createQueryBuilder()
        .insert()
        .values({
          ...context,
          status: Status.PENDING,
          failureReason: null,
        })
        .orIgnore()
        .returning('transfer_id')
        .execute();
      const transfer = await repo.findOneOrFail({
        where: { transferId: context.transferId },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        transfer.senderWalletId !== context.senderWalletId ||
        transfer.receiverWalletId !== context.receiverWalletId ||
        transfer.amount !== context.amount
      )
        throw new WalletTransferConflict(
          'Transfer context does not match recorded decision',
        );
      const created = (inserted.raw as unknown[]).length > 0;
      if (created) {
        // Any validation error rolls back this placeholder. Quarantine is saved
        // separately by the caller, never alongside an unvalidated PENDING row.
        if (bootstrap === 'existing') {
          throw new WalletTransferConflict('Missing wallet transfer decision');
        }
        const evidence = await this.evidence(manager, transfer);
        if (
          bootstrap === 'initiate' &&
          (evidence.debit || evidence.credit || evidence.refund)
        ) {
          throw new WalletTransferConflict(
            'New initiation has legacy ledger history',
          );
        }
        if (bootstrap === 'recover') {
          transfer.status = evidence.credit
            ? Status.COMPLETED
            : evidence.refund
              ? Status.FAILED
              : evidence.debit
                ? Status.DEBITED
                : Status.PENDING;
        }
      }
      const result = await apply(manager, transfer);
      await repo.save(transfer);
      return result;
    });
  }

  private async evidence(
    manager: EntityManager,
    transfer: WalletTransferContext,
  ) {
    const refundId = generateRefundTransactionId(transfer.transferId);
    const entries = await manager
      .getRepository(WalletLedgerEntryOrmEntity)
      .find({
        where: { transactionId: In([transfer.transferId, refundId]) },
      });
    let debit = false;
    let credit = false;
    let refund = false;
    for (const entry of entries) {
      if (entry.amount !== transfer.amount) {
        throw new WalletTransferConflict(
          'Ledger amount conflicts with transfer',
        );
      }
      if (
        entry.transactionId === refundId &&
        entry.walletId === transfer.senderWalletId &&
        entry.type === LedgerEntryType.REFUND
      )
        refund = true;
      else if (
        entry.transactionId === transfer.transferId &&
        entry.walletId === transfer.senderWalletId &&
        entry.type === LedgerEntryType.DEBIT
      )
        debit = true;
      else if (
        entry.transactionId === transfer.transferId &&
        entry.walletId === transfer.receiverWalletId &&
        entry.type === LedgerEntryType.CREDIT
      )
        credit = true;
      else
        throw new WalletTransferConflict(
          'Unexpected ledger wallet or operation',
        );
    }
    if ((!debit && (credit || refund)) || (credit && refund)) {
      throw new WalletTransferConflict('Contradictory legacy ledger history');
    }
    return { debit, credit, refund };
  }

  private async move(
    manager: EntityManager,
    transfer: WalletTransferContext,
    type: LedgerEntryType,
  ) {
    const isDebit = type === LedgerEntryType.DEBIT;
    const walletId =
      type === LedgerEntryType.CREDIT
        ? transfer.receiverWalletId
        : transfer.senderWalletId;
    const result = await manager
      .getRepository(WalletOrmEntity)
      .createQueryBuilder()
      .update()
      .set({
        balance: () => (isDebit ? 'balance - :amount' : 'balance + :amount'),
        updatedAt: new Date(),
      })
      .where(
        isDebit
          ? 'wallet_id = :walletId AND balance >= :amount'
          : 'wallet_id = :walletId',
        { walletId, amount: transfer.amount },
      )
      .execute();
    if (result.affected !== 1) return false;
    await manager.getRepository(WalletLedgerEntryOrmEntity).insert({
      entryId: uuidv7(),
      walletId,
      transactionId:
        type === LedgerEntryType.REFUND
          ? generateRefundTransactionId(transfer.transferId)
          : transfer.transferId,
      type,
      amount: transfer.amount,
      createdAt: new Date(),
    });
    return true;
  }

  private async emit(
    manager: EntityManager,
    transfer: WalletTransferContext,
    eventType: OutboxEventType,
    payload: Record<string, unknown>,
  ) {
    const now = new Date();
    await manager.getRepository(OutboxOrmEntity).insert({
      id: uuidv7(),
      aggregateType: OutboxAggregateType.WALLET,
      aggregateId: transfer.transferId,
      eventType,
      createdAt: now,
      publishedAt: null,
      payload: {
        ...payload,
        protocolVersion: 2,
        transferId: transfer.transferId,
        timestamp: now.toISOString(),
      },
    });
  }
}
