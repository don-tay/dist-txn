import {
  InvalidValueError,
  parseMoney,
  parseTransferId,
  parseWalletId,
  type Money,
  type TransferId,
  type WalletId,
} from '@app/common';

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

/** A malformed message can never succeed, so report it as a conflict, not a fault. */
export function parseWalletTransferContext(
  raw: Record<keyof WalletTransferContext, unknown>,
): WalletTransferContext {
  try {
    const context = {
      transferId: parseTransferId(raw.transferId),
      senderWalletId: parseWalletId(raw.senderWalletId),
      receiverWalletId: parseWalletId(raw.receiverWalletId),
      amount: parseMoney(raw.amount),
    };
    if (context.senderWalletId === context.receiverWalletId)
      throw new InvalidValueError('Sender and receiver must be different');
    return context;
  } catch (error) {
    if (!(error instanceof InvalidValueError)) throw error;
    throw new WalletTransferConflict(error.message);
  }
}

export enum RefundResult {
  REFUNDED = 'REFUNDED',
  ALREADY_REFUNDED = 'ALREADY_REFUNDED',
  NO_DEBIT = 'NO_DEBIT',
}
