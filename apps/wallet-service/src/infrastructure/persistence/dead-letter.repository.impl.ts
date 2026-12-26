import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { plainToInstance } from 'class-transformer';
import {
  DeadLetter,
  DeadLetterStatus,
} from '../../domain/entities/dead-letter.entity';
import type { DeadLetterRepository } from '../../domain/repositories/dead-letter.repository';
import { DeadLetterOrmEntity } from './dead-letter.orm-entity';

@Injectable()
export class DeadLetterRepositoryImpl implements DeadLetterRepository {
  constructor(
    @InjectRepository(DeadLetterOrmEntity)
    private readonly ormRepository: Repository<DeadLetterOrmEntity>,
  ) {}

  async save(deadLetter: DeadLetter): Promise<DeadLetter> {
    // One statement, so concurrent repeats cannot lose an attempt.
    const [saved] = await this.ormRepository.query<
      Pick<DeadLetter, 'attemptCount' | 'createdAt'>[]
    >(
      `INSERT INTO dead_letter_queue AS dlq
         (id, original_topic, original_payload, error_message, error_stack,
          attempt_count, status, processed_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE SET
         original_payload = EXCLUDED.original_payload,
         attempt_count = dlq.attempt_count + EXCLUDED.attempt_count,
         status = EXCLUDED.status,
         processed_at = EXCLUDED.processed_at
       RETURNING attempt_count AS "attemptCount", created_at AS "createdAt"`,
      [
        deadLetter.id,
        deadLetter.originalTopic,
        JSON.stringify(deadLetter.originalPayload),
        deadLetter.errorMessage,
        deadLetter.errorStack,
        deadLetter.attemptCount,
        deadLetter.status,
        deadLetter.processedAt,
        deadLetter.createdAt,
      ],
    );
    return plainToInstance(DeadLetter, Object.assign({}, deadLetter, saved), {
      excludeExtraneousValues: true,
    });
  }

  async findById(id: string): Promise<DeadLetter | null> {
    const entity = await this.ormRepository.findOne({ where: { id } });
    return entity
      ? plainToInstance(DeadLetter, entity, { excludeExtraneousValues: true })
      : null;
  }

  async findAll(status?: DeadLetterStatus): Promise<DeadLetter[]> {
    const query = this.ormRepository
      .createQueryBuilder('dlq')
      .orderBy('dlq.created_at', 'DESC');

    if (status) {
      query.where('dlq.status = :status', { status });
    }

    const entities = await query.getMany();
    return entities.map((entity) =>
      plainToInstance(DeadLetter, entity, { excludeExtraneousValues: true }),
    );
  }

  async updateStatus(
    entry: DeadLetter,
    status: DeadLetterStatus,
    processedAt?: Date,
  ): Promise<boolean> {
    // A concurrent quarantine increments the count and reopens the entry.
    const result = await this.ormRepository.update(
      { id: entry.id, attemptCount: entry.attemptCount },
      { status, processedAt: processedAt ?? null },
    );
    return result.affected === 1;
  }
}
