import type { Wallet } from '../entities/wallet.entity';
import type { WalletLedgerEntry } from '../entities/wallet-ledger-entry.entity';

export const WALLET_REPOSITORY = Symbol('WALLET_REPOSITORY');

export interface WalletRepository {
  save(wallet: Wallet): Promise<Wallet>;
  findById(walletId: string): Promise<Wallet | null>;
  existsByUserId(userId: string): Promise<boolean>;
  /**
   * Check if a ledger entry exists for given wallet and transaction (idempotency check).
   */
  findLedgerEntry(
    walletId: string,
    transactionId: string,
  ): Promise<WalletLedgerEntry | null>;
}
