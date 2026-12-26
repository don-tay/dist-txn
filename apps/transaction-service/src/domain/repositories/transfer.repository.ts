import type { TransferId } from '@app/common';
import type { Transfer } from '../entities/transfer.entity';

export const TRANSFER_REPOSITORY = Symbol('TRANSFER_REPOSITORY');

export interface TransferRepository {
  /** Returns false if another handler already changed the transfer. */
  save(transfer: Transfer): Promise<boolean>;
  findById(transferId: TransferId): Promise<Transfer | null>;
  requestDueRecoveries(limit: number, retryIntervalMs: number): Promise<number>;
}
