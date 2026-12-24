import {
  OutboxAggregateType,
  OutboxEventType,
  type TransferCompletedEvent,
  type TransferFailedEvent,
  type TransferInitiatedEvent,
  type WalletCreditFailedEvent,
} from '@app/common';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Repository } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import {
  Transfer,
  TransferEventType,
  TransferStatus,
} from '../../domain/entities/transfer.entity';
import type { TransferRepository } from '../../domain/repositories/transfer.repository';
import { OutboxOrmEntity } from './outbox.orm-entity';
import { TransferOrmEntity } from './transfer.orm-entity';

@Injectable()
export class TransferRepositoryImpl implements TransferRepository {
  constructor(
    @InjectRepository(TransferOrmEntity)
    private readonly ormRepository: Repository<TransferOrmEntity>,
  ) {}

  async save(transfer: Transfer): Promise<boolean> {
    const { state, previousStatus } = transfer;
    if (previousStatus === state.status) return false;

    return this.ormRepository.manager.transaction(async (manager) => {
      const transfers = manager.getRepository(TransferOrmEntity);
      if (previousStatus === null) {
        await transfers.insert(state);
      } else {
        // A timeout and a wallet result can both act on the same snapshot.
        // Only the winner may enqueue its events.
        const { transferId, status, failureReason, updatedAt } = state;
        const result = await transfers.update(
          { transferId, status: previousStatus },
          { status, failureReason, updatedAt },
        );
        if (result.affected !== 1) return false;
      }

      if (transfer.events.length) {
        await manager
          .getRepository(OutboxOrmEntity)
          .insert(outboxEntries(transfer));
      }
      return true;
    });
  }

  async findById(transferId: string): Promise<Transfer | null> {
    const entity = await this.ormRepository.findOneBy({ transferId });
    return entity ? Transfer.restore(entity) : null;
  }

  async findStuckTransfers(now: Date, limit: number): Promise<Transfer[]> {
    const entities = await this.ormRepository.find({
      where: {
        status: In([TransferStatus.PENDING, TransferStatus.DEBITED]),
        timeoutAt: LessThan(now),
      },
      take: limit,
      order: { timeoutAt: 'ASC' },
    });
    return entities.map((entity) => Transfer.restore(entity));
  }
}

function outboxEntries(transfer: Transfer) {
  const { transferId, senderWalletId, receiverWalletId, amount, updatedAt } =
    transfer.state;
  const common = { transferId, timestamp: updatedAt.toISOString() };
  return transfer.events.map((event) => {
    const entry = {
      id: uuidv7(),
      aggregateType: OutboxAggregateType.TRANSFER,
      aggregateId: transferId,
      createdAt: updatedAt,
      publishedAt: null,
    };
    switch (event.type) {
      case TransferEventType.INITIATED:
        return {
          ...entry,
          eventType: OutboxEventType.TRANSFER_INITIATED,
          payload: {
            ...common,
            senderWalletId,
            receiverWalletId,
            amount,
          } satisfies TransferInitiatedEvent,
        };
      case TransferEventType.COMPLETED:
        return {
          ...entry,
          eventType: OutboxEventType.TRANSFER_COMPLETED,
          payload: common satisfies TransferCompletedEvent,
        };
      case TransferEventType.FAILED:
        return {
          ...entry,
          eventType: OutboxEventType.TRANSFER_FAILED,
          payload: {
            ...common,
            reason: event.reason,
          } satisfies TransferFailedEvent,
        };
      case TransferEventType.REFUND_REQUESTED:
        // The wallet consumer uses the existing credit-failed topic for compensation.
        return {
          ...entry,
          eventType: OutboxEventType.WALLET_CREDIT_FAILED,
          payload: {
            ...common,
            walletId: receiverWalletId,
            senderWalletId,
            amount,
            reason: 'Saga timeout: triggering compensation',
          } satisfies WalletCreditFailedEvent,
        };
    }
  });
}
