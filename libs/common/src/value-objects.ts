import { validate as isUuid } from 'uuid';

declare const brand: unique symbol;
type Branded<T, Name extends string> = T & { readonly [brand]: Name };

/**
 * Immutable values shared by both services. They are primitives at runtime, so
 * `===`, JSON and TypeORM work unchanged. Create them with the parse functions:
 * a type assertion bypasses the rules below.
 */
export type TransferId = Branded<string, 'TransferId'>;
export type WalletId = Branded<string, 'WalletId'>;
/** Positive number of cents that JavaScript can represent exactly. */
export type Money = Branded<number, 'Money'>;

export class InvalidValueError extends Error {}

// PostgreSQL returns UUIDs in lowercase, so other spellings would not match.
function parseUuid(value: unknown, name: string): string {
  if (typeof value !== 'string' || !isUuid(value)) {
    throw new InvalidValueError(`${name} must be a UUID`);
  }
  return value.toLowerCase();
}

export function parseTransferId(value: unknown): TransferId {
  return parseUuid(value, 'Transfer ID') as TransferId;
}

export function parseWalletId(value: unknown): WalletId {
  return parseUuid(value, 'Wallet ID') as WalletId;
}

export function parseMoney(value: unknown): Money {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new InvalidValueError('Amount must be a positive safe integer');
  }
  return value as Money;
}
