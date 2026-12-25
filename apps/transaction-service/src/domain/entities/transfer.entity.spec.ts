import { Transfer, TransferEventType, TransferStatus } from './transfer.entity';

const details = {
  transferId: 'transfer',
  senderWalletId: 'sender',
  receiverWalletId: 'receiver',
  amount: 500,
  createdAt: new Date(0),
  timeoutAt: new Date(1000),
};
const expiredAt = new Date(1001);

describe('Transfer', () => {
  const pending = Transfer.initiate(details);
  const debited = pending.recordDebit();
  if (!debited) throw new Error('Expected a pending transfer to accept debit');

  it.each([0, -1, 1.5])('rejects amount %s', (amount) => {
    expect(() => Transfer.initiate({ ...details, amount })).toThrow(
      'positive integer',
    );
  });

  it('rejects transfers to the same wallet', () => {
    expect(() =>
      Transfer.initiate({
        ...details,
        receiverWalletId: details.senderWalletId,
      }),
    ).toThrow('different');
  });

  it('records initiation once and completes after debit', () => {
    expect(pending.state.status).toBe(TransferStatus.PENDING);
    expect(pending.events).toEqual([{ type: TransferEventType.INITIATED }]);
    expect(Transfer.restore(pending.state).events).toEqual([]);
    expect(debited.state.status).toBe(TransferStatus.DEBITED);
    expect(debited.events).toEqual([]);
    expect(debited.recordDebit()).toBeNull();
    expect(debited.rejectDebit('late')).toBeNull();
    const completed = debited.recordCredit();
    expect(completed?.state.status).toBe(TransferStatus.COMPLETED);
    expect(completed?.events).toEqual([{ type: TransferEventType.COMPLETED }]);
  });

  it('completes on a credit that arrives before the debit event', () => {
    const completed = pending.recordCredit();
    expect(completed?.previousStatus).toBe(TransferStatus.PENDING);
    expect(completed?.state.status).toBe(TransferStatus.COMPLETED);
    expect(completed?.events).toEqual([{ type: TransferEventType.COMPLETED }]);
  });

  it('records the wallet rejection without requesting a second refund', () => {
    for (const failed of [
      pending.rejectDebit('rejected'),
      debited.rejectCredit('rejected'),
      pending.rejectCredit('rejected'),
    ]) {
      if (!failed) throw new Error('Expected rejection');
      expect(failed.state.failureReason).toBe('rejected');
      expect(failed.events).toEqual([
        { type: TransferEventType.FAILED, reason: 'rejected' },
      ]);
    }
  });

  it('requests a refund only if a debited transfer times out', () => {
    expect(debited.expire(details.timeoutAt)).toBeNull();
    expect(pending.expire(expiredAt)?.events.map((e) => e.type)).toEqual([
      TransferEventType.FAILED,
    ]);
    expect(debited.expire(expiredAt)?.events.map((e) => e.type)).toEqual([
      TransferEventType.FAILED,
      TransferEventType.REFUND_REQUESTED,
    ]);
  });

  it.each([
    debited.recordCredit(),
    pending.recordCredit(),
    pending.rejectDebit('insufficient funds'),
    pending.rejectCredit('early'),
  ])('ignores all late results after $state.status', (transfer) => {
    if (!transfer) throw new Error('Expected a terminal transfer');
    expect(transfer.recordDebit()).toBeNull();
    expect(transfer.rejectDebit('late')).toBeNull();
    expect(transfer.recordCredit()).toBeNull();
    expect(transfer.rejectCredit('late')).toBeNull();
    expect(transfer.expire(expiredAt)).toBeNull();
  });
});
