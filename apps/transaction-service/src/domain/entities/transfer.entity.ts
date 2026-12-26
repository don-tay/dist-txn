import type { Money, TransferId, WalletId } from '@app/common';

export enum TransferStatus {
  PENDING = 'PENDING',
  DEBITED = 'DEBITED',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
}

interface TransferDetails {
  readonly transferId: TransferId;
  readonly senderWalletId: WalletId;
  readonly receiverWalletId: WalletId;
  readonly amount: Money;
  readonly timeoutAt: Date;
  readonly createdAt: Date;
}

interface TransferState extends TransferDetails {
  readonly status: TransferStatus;
  readonly failureReason: string | null;
  readonly updatedAt: Date;
}

type BrandedField =
  'transferId' | 'senderWalletId' | 'receiverWalletId' | 'amount';

interface PersistedTransferState extends Omit<TransferState, BrandedField> {
  readonly transferId: string;
  readonly senderWalletId: string;
  readonly receiverWalletId: string;
  readonly amount: number;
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

  static initiate(details: TransferDetails): Transfer {
    if (details.senderWalletId === details.receiverWalletId) {
      throw new Error('Sender and receiver wallets must be different');
    }
    return new Transfer(
      {
        ...details,
        status: TransferStatus.PENDING,
        failureReason: null,
        updatedAt: details.createdAt,
      },
      null,
      [{ type: TransferEventType.INITIATED }],
    );
  }

  /**
   * Trusts stored rows. Validating here would let one old row with an unsafe
   * amount abort a whole recovery batch.
   */
  static restore(state: PersistedTransferState): Transfer {
    return new Transfer(state as TransferState, state.status, []);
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

  recordRecovery(outcome: {
    status: 'COMPLETED' | 'FAILED';
    reason: string | null;
  }): Transfer | null {
    if (!this.canSettleCredit()) return null;
    return outcome.status === 'COMPLETED'
      ? this.recordCredit()
      : this.fail(outcome.reason ?? 'Wallet recovery: cancelled', new Date());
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
