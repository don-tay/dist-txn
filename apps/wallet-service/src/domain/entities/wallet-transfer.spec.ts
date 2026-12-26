import {
  parseWalletTransferContext,
  WalletTransferConflict,
} from './wallet-transfer';

const context = {
  transferId: '01a2ae10-0082-7028-b9d1-2adf68948e9b',
  senderWalletId: '01a2ae10-0082-7028-b9d1-2adf68948e9c',
  receiverWalletId: '01a2ae10-0082-7028-b9d1-2adf68948e9d',
  amount: 500,
};

describe('parseWalletTransferContext', () => {
  it('canonicalises IDs and drops other fields', () => {
    const raw = {
      ...context,
      transferId: context.transferId.toUpperCase(),
      reason: 'ignored',
    };
    expect(parseWalletTransferContext(raw)).toEqual(context);
  });

  it.each([
    { transferId: undefined },
    { senderWalletId: 'wallet' },
    { receiverWalletId: context.senderWalletId.toUpperCase() },
    { amount: 2 ** 53 },
  ])('reports %j as a conflict', (invalid) => {
    expect(() =>
      parseWalletTransferContext({ ...context, ...invalid }),
    ).toThrow(WalletTransferConflict);
  });
});
