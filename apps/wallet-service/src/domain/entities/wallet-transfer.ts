import type { Money, TransferId, WalletId } from '@app/common';

export enum WalletTransferStatus {
  PENDING = 'PENDING',
  DEBITED = 'DEBITED',
  COMPLETED = 'COMPLETED',
  REFUND_PENDING = 'REFUND_PENDING',
  FAILED = 'FAILED',
}

export interface WalletTransferContext {
  readonly transferId: TransferId;
  readonly senderWalletId: WalletId;
  readonly receiverWalletId: WalletId;
  readonly amount: Money;
}

export class WalletTransferConflict extends Error {}

export enum RefundResult {
  REFUNDED = 'REFUNDED',
  ALREADY_REFUNDED = 'ALREADY_REFUNDED',
  NO_DEBIT = 'NO_DEBIT',
}
