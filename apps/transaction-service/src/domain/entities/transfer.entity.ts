export enum TransferStatus {
  PENDING = 'PENDING',
  DEBITED = 'DEBITED',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
}

interface TransferDetails {
  readonly transferId: string;
  readonly senderWalletId: string;
  readonly receiverWalletId: string;
  readonly amount: number;
  readonly timeoutAt: Date;
  readonly createdAt: Date;
}

interface TransferState extends TransferDetails {
  readonly status: TransferStatus;
  readonly failureReason: string | null;
  readonly updatedAt: Date;
}

export enum TransferEventType {
  INITIATED = 'TransferInitiated',
  COMPLETED = 'TransferCompleted',
  FAILED = 'TransferFailed',
  REFUND_REQUESTED = 'RefundRequested',
}

type TransferEvent =
  | { type: TransferEventType.INITIATED }
  | { type: TransferEventType.COMPLETED }
  | { type: TransferEventType.FAILED; reason: string }
  | { type: TransferEventType.REFUND_REQUESTED };

export enum WalletResult {
  IGNORED = 'IGNORED',
  AWAITING_DEBIT = 'AWAITING_DEBIT',
}

export type WalletTransition = Transfer | WalletResult;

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
    if (!Number.isInteger(details.amount) || details.amount <= 0) {
      throw new Error('Transfer amount must be a positive integer');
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

  static restore(state: TransferState): Transfer {
    return new Transfer(state, state.status, []);
  }

  recordDebit(): WalletTransition {
    if (this.state.status !== TransferStatus.PENDING)
      return WalletResult.IGNORED;
    return this.transition(TransferStatus.DEBITED, [], null, new Date());
  }

  recordCredit(): WalletTransition {
    if (this.state.status === TransferStatus.PENDING)
      return WalletResult.AWAITING_DEBIT;
    if (this.state.status !== TransferStatus.DEBITED)
      return WalletResult.IGNORED;
    return this.transition(
      TransferStatus.COMPLETED,
      [{ type: TransferEventType.COMPLETED }],
      null,
      new Date(),
    );
  }

  rejectDebit(reason: string): WalletTransition {
    if (this.state.status !== TransferStatus.PENDING)
      return WalletResult.IGNORED;
    return this.fail({ reason, now: new Date(), requestRefund: false });
  }

  rejectCredit(reason: string): WalletTransition {
    if (this.state.status === TransferStatus.PENDING)
      return WalletResult.AWAITING_DEBIT;
    if (this.state.status !== TransferStatus.DEBITED)
      return WalletResult.IGNORED;
    // The wallet service already handles the refund on a credit rejection.
    return this.fail({ reason, now: new Date(), requestRefund: false });
  }

  expire(now: Date): Transfer | null {
    if (now <= this.state.timeoutAt) return null;
    switch (this.state.status) {
      case TransferStatus.PENDING:
        return this.fail({
          reason: 'Saga timeout: debit not processed within timeout period',
          now,
          requestRefund: false,
        });
      case TransferStatus.DEBITED:
        return this.fail({
          reason: 'Saga timeout: credit not processed within timeout period',
          now,
          requestRefund: true,
        });
      default:
        return null;
    }
  }

  private fail(args: {
    reason: string;
    now: Date;
    requestRefund: boolean;
  }): Transfer {
    const { reason, now, requestRefund } = args;
    const events: TransferEvent[] = [
      { type: TransferEventType.FAILED, reason },
    ];
    if (requestRefund)
      events.push({ type: TransferEventType.REFUND_REQUESTED });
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
