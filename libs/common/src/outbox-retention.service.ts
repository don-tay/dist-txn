import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource } from 'typeorm';

@Injectable()
export class OutboxRetentionService {
  private readonly days?: number;

  constructor(
    private readonly db: DataSource,
    config: ConfigService,
  ) {
    const raw = config.get<string>('OUTBOX_RETENTION_DAYS');
    if (raw === undefined) return;
    if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 36500) {
      throw new Error(
        'OUTBOX_RETENTION_DAYS must be an integer from 1 to 36500',
      );
    }
    this.days = Number(raw);
  }

  @Cron(CronExpression.EVERY_MINUTE, { waitForCompletion: true })
  async prune(): Promise<void> {
    if (this.days === undefined) return;

    // Lock and delete in one statement. Other replicas skip this batch.
    await this.db.query(
      `WITH expired AS (
         SELECT id FROM outbox
         WHERE published_at < statement_timestamp() - $1::int * interval '24 hours'
         ORDER BY published_at, id
         LIMIT 1000 FOR UPDATE SKIP LOCKED
       )
       DELETE FROM outbox AS o USING expired
       WHERE o.id = expired.id AND o.published_at IS NOT NULL`,
      [this.days],
    );
  }
}
