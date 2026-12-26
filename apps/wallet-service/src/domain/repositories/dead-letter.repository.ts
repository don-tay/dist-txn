import type {
  DeadLetter,
  DeadLetterStatus,
} from '../entities/dead-letter.entity';

/**
 * Repository interface for dead letter queue operations.
 */
export interface DeadLetterRepository {
  /**
   * Save a dead letter entry. If its ID exists, add the attempts, keep the
   * original creation time and reopen the entry with the new payload.
   */
  save(deadLetter: DeadLetter): Promise<DeadLetter>;

  /**
   * Find a dead letter by ID.
   */
  findById(id: string): Promise<DeadLetter | null>;

  /**
   * Find all dead letters, optionally filtered by status.
   */
  findAll(status?: DeadLetterStatus): Promise<DeadLetter[]>;

  /**
   * Update only the occurrence read by replay. False means no matching row.
   */
  updateStatus(
    entry: DeadLetter,
    status: DeadLetterStatus,
    processedAt?: Date,
  ): Promise<boolean>;
}

export const DEAD_LETTER_REPOSITORY = Symbol('DEAD_LETTER_REPOSITORY');
