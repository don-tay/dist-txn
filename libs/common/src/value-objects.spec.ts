import {
  InvalidValueError,
  parseMoney,
  parseTransferId,
  parseWalletId,
} from './value-objects';

const id = '01a2ae10-0082-7028-b9d1-2adf68948e9b';

describe('Value objects', () => {
  it.each([parseTransferId, parseWalletId])(
    '%p canonicalises UUIDs',
    (parse) => {
      expect(parse(id.toUpperCase())).toBe(id);
      for (const value of ['', 'wallet', ` ${id}`, 1, null, undefined, [id]]) {
        expect(() => parse(value)).toThrow(InvalidValueError);
      }
    },
  );

  it('accepts only positive safe integers as money', () => {
    expect(parseMoney(1)).toBe(1);
    expect(parseMoney(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    for (const value of [0, -1, 1.5, 2 ** 53, NaN, Infinity, '1', null]) {
      expect(() => parseMoney(value)).toThrow(InvalidValueError);
    }
  });
});
