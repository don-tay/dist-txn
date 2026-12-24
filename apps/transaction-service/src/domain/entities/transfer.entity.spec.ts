import {
  Transfer,
  TransferEventType,
  TransferStatus,
  WalletResult,
} from './transfer.entity';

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
  if (!(debited instanceof Transfer))
    throw new Error('Expected a pending transfer to accept debit');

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

  it('records initiation once and only completes after debit', () => {
    expect(pending.state.status).toBe(TransferStatus.PENDING);
    expect(pending.events).toEqual([{ type: TransferEventType.INITIATED }]);
    expect(Transfer.restore(pending.state).events).toEqual([]);
    expect(pending.recordCredit()).toBe(WalletResult.AWAITING_DEBIT);
    expect(pending.rejectCredit('early')).toBe(WalletResult.AWAITING_DEBIT);
    expect(debited.state.status).toBe(TransferStatus.DEBITED);
    expect(debited.events).toEqual([]);
    expect(debited.recordDebit()).toBe(WalletResult.IGNORED);
    expect(debited.rejectDebit('late')).toBe(WalletResult.IGNORED);
    const completed = debited.recordCredit();
    if (!(completed instanceof Transfer))
      throw new Error('Expected completion');
    expect(completed.state.status).toBe(TransferStatus.COMPLETED);
    expect(completed.events).toEqual([{ type: TransferEventType.COMPLETED }]);
  });

  it('records the wallet rejection without requesting a second refund', () => {
    for (const failed of [
      pending.rejectDebit('rejected'),
      debited.rejectCredit('rejected'),
    ]) {
      if (!(failed instanceof Transfer)) throw new Error('Expected rejection');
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

  it.each([debited.recordCredit(), pending.rejectDebit('insufficient funds')])(
    'ignores all late results after $state.status',
    (transfer) => {
      if (!(transfer instanceof Transfer))
        throw new Error('Expected a terminal transfer');
      expect(transfer.recordDebit()).toBe(WalletResult.IGNORED);
      expect(transfer.rejectDebit('late')).toBe(WalletResult.IGNORED);
      expect(transfer.recordCredit()).toBe(WalletResult.IGNORED);
      expect(transfer.rejectCredit('late')).toBe(WalletResult.IGNORED);
      expect(transfer.expire(expiredAt)).toBeNull();
    },
  );
});
