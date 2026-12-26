import { parseMoney, parseWalletId } from '@app/common';
import { validate as isUuid } from 'uuid';
import { Transfer, TransferEventType, TransferStatus } from './transfer.entity';

const details = {
  senderWalletId: parseWalletId('01a2ae10-0082-7028-b9d1-2adf68948e9c'),
  receiverWalletId: parseWalletId('01a2ae10-0082-7028-b9d1-2adf68948e9d'),
  amount: parseMoney(500),
  createdAt: new Date(0),
  timeoutAt: new Date(1000),
};
const expiredAt = new Date(1001);

describe('Transfer', () => {
  const pending = Transfer.initiate(details);
  const debited = pending.recordDebit();
  if (!debited) throw new Error('Expected a pending transfer to accept debit');

  it('rejects transfers to the same wallet', () => {
    expect(() =>
      Transfer.initiate({
        ...details,
        receiverWalletId: details.senderWalletId,
      }),
    ).toThrow('different');
  });

  it('creates its own ID', () => {
    const { state } = Transfer.initiate(details);
    expect(state).toMatchObject(details);
    expect(isUuid(state.transferId)).toBe(true);
    expect(state.transferId).not.toBe(pending.state.transferId);
  });

  it.each(['REFUND_PENDING', 'PENDING', 'completed', undefined, null, 1])(
    'does not settle on the unconfirmed recovery status %s',
    (status) => {
      for (const transfer of [pending, debited])
        expect(transfer.recordRecovery({ status, reason: null })).toBeNull();
    },
  );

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

  it('requests wallet recovery without guessing a terminal timeout outcome', () => {
    expect(debited.requestRecovery(new Date(999))).toBeNull();
    for (const transfer of [pending, debited]) {
      const recovery = transfer.requestRecovery(expiredAt);
      expect(recovery?.state.status).toBe(transfer.state.status);
      expect(recovery?.events).toEqual([
        { type: TransferEventType.RECOVERY_REQUESTED },
      ]);
    }
    expect(
      pending.recordRecovery({ status: 'COMPLETED', reason: null })?.state
        .status,
    ).toBe(TransferStatus.COMPLETED);
    expect(
      pending.recordRecovery({ status: 'FAILED', reason: 'Cancelled' })?.events,
    ).toEqual([{ type: TransferEventType.FAILED, reason: 'Cancelled' }]);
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
    expect(transfer.requestRecovery(expiredAt)).toBeNull();
  });
});
