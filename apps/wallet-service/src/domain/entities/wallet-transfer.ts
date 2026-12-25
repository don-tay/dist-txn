export enum WalletTransferStatus {
  PENDING = 'PENDING',
  DEBITED = 'DEBITED',
  COMPLETED = 'COMPLETED',
  REFUND_PENDING = 'REFUND_PENDING',
  FAILED = 'FAILED',
}

export interface WalletTransferContext {
  readonly transferId: string;
  readonly senderWalletId: string;
  readonly receiverWalletId: string;
  readonly amount: number;
}

export class WalletTransferConflict extends Error {}

export enum RefundResult {
  REFUNDED = 'REFUNDED',
  ALREADY_REFUNDED = 'ALREADY_REFUNDED',
  NO_DEBIT = 'NO_DEBIT',
}
