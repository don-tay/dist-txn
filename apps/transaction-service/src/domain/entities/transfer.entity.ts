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

type TransferEvent =
  | { type: 'TransferInitiated' }
  | { type: 'TransferCompleted' }
  | { type: 'TransferFailed'; reason: string }
  | { type: 'RefundRequested' };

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
      [{ type: 'TransferInitiated' }],
    );
  }

  static restore(state: TransferState): Transfer {
    return new Transfer(state, state.status, []);
  }

  recordDebit(): Transfer | null {
    if (this.state.status !== TransferStatus.PENDING) return null;
    return this.transition(TransferStatus.DEBITED, []);
  }

  recordCredit(): Transfer | null {
    if (this.state.status !== TransferStatus.DEBITED) return null;
    return this.transition(TransferStatus.COMPLETED, [
      { type: 'TransferCompleted' },
    ]);
  }

  rejectDebit(reason: string): Transfer | null {
    if (this.state.status !== TransferStatus.PENDING) return null;
    return this.fail(reason);
  }

  rejectCredit(reason: string): Transfer | null {
    if (this.state.status !== TransferStatus.DEBITED) return null;
    // The wallet service already handles the refund on a credit rejection.
    return this.fail(reason);
  }

  expire(now: Date): Transfer | null {
    if (now <= this.state.timeoutAt) return null;
    switch (this.state.status) {
      case TransferStatus.PENDING:
        return this.fail(
          'Saga timeout: debit not processed within timeout period',
          now,
        );
      case TransferStatus.DEBITED:
        return this.fail(
          'Saga timeout: credit not processed within timeout period',
          now,
          true,
        );
      default:
        return null;
    }
  }

  private fail(
    reason: string,
    now = new Date(),
    requestRefund = false,
  ): Transfer {
    const events: TransferEvent[] = [{ type: 'TransferFailed', reason }];
    if (requestRefund) events.push({ type: 'RefundRequested' });
    return this.transition(TransferStatus.FAILED, events, reason, now);
  }

  private transition(
    status: TransferStatus,
    events: TransferEvent[],
    failureReason: string | null = null,
    updatedAt = new Date(),
  ): Transfer {
    return new Transfer(
      { ...this.state, status, failureReason, updatedAt },
      this.state.status,
      events,
    );
  }
}
