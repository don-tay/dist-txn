import {
  parseMoney,
  parseTransferId,
  parseWalletId,
  type Money,
  type TransferId,
  type WalletId,
} from '@app/common';
import { v7 as uuidv7 } from 'uuid';

export enum TransferStatus {
  PENDING = 'PENDING',
  DEBITED = 'DEBITED',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
}

interface NewTransfer {
  readonly senderWalletId: string;
  readonly receiverWalletId: string;
  readonly amount: number;
  readonly timeoutAt: Date;
  readonly createdAt: Date;
}

interface TransferState {
  readonly transferId: TransferId;
  readonly senderWalletId: WalletId;
  readonly receiverWalletId: WalletId;
  readonly amount: Money;
  readonly timeoutAt: Date;
  readonly createdAt: Date;
  readonly status: TransferStatus;
  readonly failureReason: string | null;
  readonly updatedAt: Date;
}

export enum TransferEventType {
  INITIATED = 'TransferInitiated',
  COMPLETED = 'TransferCompleted',
  FAILED = 'TransferFailed',
  RECOVERY_REQUESTED = 'TransferRecoveryRequested',
}

type TransferEvent =
  | { type: TransferEventType.INITIATED }
  | { type: TransferEventType.COMPLETED }
  | { type: TransferEventType.FAILED; reason: string }
  | { type: TransferEventType.RECOVERY_REQUESTED };

export class Transfer {
  private constructor(
    readonly state: TransferState,
    readonly previousStatus: TransferStatus | null,
    readonly events: readonly TransferEvent[],
  ) {}

  static initiate(details: NewTransfer): Transfer {
    const senderWalletId = parseWalletId(details.senderWalletId);
    const receiverWalletId = parseWalletId(details.receiverWalletId);
    if (senderWalletId === receiverWalletId) {
      throw new Error('Sender and receiver wallets must be different');
    }
    return new Transfer(
      {
        transferId: parseTransferId(uuidv7()),
        senderWalletId,
        receiverWalletId,
        amount: parseMoney(details.amount),
        timeoutAt: details.timeoutAt,
        createdAt: details.createdAt,
        status: TransferStatus.PENDING,
        failureReason: null,
        updatedAt: details.createdAt,
      },
      null,
      [{ type: TransferEventType.INITIATED }],
    );
  }

  /**
   * Trusts stored rows: old ones may hold an unsafe amount despite the `Money`
   * type. Validating here would let one of them abort a whole recovery batch.
   */
  static restore(state: TransferState): Transfer {
    return new Transfer(state, state.status, []);
  }

  recordDebit(): Transfer | null {
    if (this.state.status !== TransferStatus.PENDING) return null;
    return this.transition(TransferStatus.DEBITED, [], null, new Date());
  }

  recordCredit(): Transfer | null {
    if (!this.canSettleCredit()) return null;
    return this.transition(
      TransferStatus.COMPLETED,
      [{ type: TransferEventType.COMPLETED }],
      null,
      new Date(),
    );
  }

  rejectDebit(reason: string): Transfer | null {
    if (this.state.status !== TransferStatus.PENDING) return null;
    return this.fail(reason, new Date());
  }

  rejectCredit(reason: string): Transfer | null {
    if (!this.canSettleCredit()) return null;
    // The wallet service already handles the refund on a credit rejection.
    return this.fail(reason, new Date());
  }

  requestRecovery(now: Date): Transfer | null {
    if (now < this.state.timeoutAt || !this.canSettleCredit()) return null;
    return this.transition(
      this.state.status,
      [{ type: TransferEventType.RECOVERY_REQUESTED }],
      this.state.failureReason,
      now,
    );
  }

  /** Settles only on a confirmed terminal status; the message is unvalidated. */
  recordRecovery(outcome: {
    status: unknown;
    reason: string | null;
  }): Transfer | null {
    if (!this.canSettleCredit()) return null;
    switch (outcome.status) {
      case TransferStatus.COMPLETED:
        return this.recordCredit();
      case TransferStatus.FAILED:
        return this.fail(
          outcome.reason ?? 'Wallet recovery: cancelled',
          new Date(),
        );
      default:
        return null;
    }
  }

  private canSettleCredit(): boolean {
    // Wallets only attempt a credit after the debit commits, so a credit result
    // proves the debit even if wallet.debited has not been processed yet.
    return (
      this.state.status === TransferStatus.PENDING ||
      this.state.status === TransferStatus.DEBITED
    );
  }

  private fail(reason: string, now: Date): Transfer {
    const events: TransferEvent[] = [
      { type: TransferEventType.FAILED, reason },
    ];
    return this.transition(TransferStatus.FAILED, events, reason, now);
  }

  private transition(
    status: TransferStatus,
    events: TransferEvent[],
    failureReason: string | null,
    updatedAt: Date,
  ): Transfer {
    return new Transfer(
      { ...this.state, status, failureReason, updatedAt },
      this.state.status,
      events,
    );
  }
}
