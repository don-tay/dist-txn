import type { Transfer } from '../entities/transfer.entity';

export const TRANSFER_REPOSITORY = Symbol('TRANSFER_REPOSITORY');

export interface TransferRepository {
  /** Returns false if another handler already changed the transfer. */
  save(transfer: Transfer): Promise<boolean>;
  findById(transferId: string): Promise<Transfer | null>;
  findStuckTransfers(now: Date, limit?: number): Promise<Transfer[]>;
}
