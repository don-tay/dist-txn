import {
  OutboxAggregateType,
  OutboxEventType,
  type TransferCompletedEvent,
  type TransferFailedEvent,
  type TransferId,
  type TransferInitiatedEvent,
  type TransferRecoveryRequestedEvent,
} from '@app/common';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import {
  Transfer,
  TransferEventType,
  TransferStatus,
} from '../../domain/entities/transfer.entity';
import type { TransferRepository } from '../../domain/repositories/transfer.repository';
import { OutboxOrmEntity } from './outbox.orm-entity';
import { TransferOrmEntity } from './transfer.orm-entity';

const MAX_RETRY_MS = 300_000;
const MAX_ATTEMPTS = 2_147_483_647; // PostgreSQL integer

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

  async findById(transferId: TransferId): Promise<Transfer | null> {
    const entity = await this.ormRepository.findOneBy({ transferId });
    return entity ? Transfer.restore(entity) : null;
  }

  async requestDueRecoveries(
    limit: number,
    retryIntervalMs: number,
  ): Promise<number> {
    return this.ormRepository.manager.transaction(async (manager) => {
      const [clock] = await manager.query<{ now: Date }[]>(
        'SELECT clock_timestamp() AS now',
      );
      if (!clock) throw new Error('Database clock unavailable');
      const { now } = clock;
      const transfers = manager.getRepository(TransferOrmEntity);
      const due = await transfers
        .createQueryBuilder('transfer')
        .setLock('pessimistic_write')
        .setOnLocked('skip_locked')
        .where('transfer.status IN (:...statuses)', {
          statuses: [TransferStatus.PENDING, TransferStatus.DEBITED],
        })
        .andWhere(
          'COALESCE(transfer.next_recovery_at, transfer.timeout_at) <= :now',
          { now },
        )
        .orderBy(
          'COALESCE(transfer.next_recovery_at, transfer.timeout_at)',
          'ASC',
        )
        .addOrderBy('transfer.transfer_id', 'ASC')
        .take(limit)
        .getMany();
      for (const entity of due) {
        const recovery = Transfer.restore(entity).requestRecovery(now);
        if (!recovery) continue;
        // The sixth request reaches the five-minute cap. Bound the exponent
        // independently of how long the transfer has remained unresolved.
        const delay = Math.min(
          MAX_RETRY_MS,
          retryIntervalMs * 2 ** Math.min(entity.recoveryAttempts, 5),
        );
        await transfers.update(entity.transferId, {
          recoveryAttempts: Math.min(entity.recoveryAttempts + 1, MAX_ATTEMPTS),
          nextRecoveryAt: new Date(now.getTime() + delay),
        });
        await manager
          .getRepository(OutboxOrmEntity)
          .insert(outboxEntries(recovery));
      }
      return due.length;
    });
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
            protocolVersion: 2,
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
      case TransferEventType.RECOVERY_REQUESTED:
        return {
          ...entry,
          eventType: OutboxEventType.TRANSFER_RECOVERY_REQUESTED,
          payload: {
            ...common,
            protocolVersion: 2,
            receiverWalletId,
            senderWalletId,
            amount,
          } satisfies TransferRecoveryRequestedEvent,
        };
    }
  });
}
