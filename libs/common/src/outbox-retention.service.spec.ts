import { ConfigService } from '@nestjs/config';
import { jest } from '@jest/globals';
import { DataSource } from 'typeorm';
import { OutboxRetentionService } from './outbox-retention.service';

describe('Outbox retention', () => {
  const db = new DataSource({ type: 'postgres' });

  it('does not query the database when unset', async () => {
    const config = new ConfigService();
    jest.spyOn(config, 'get').mockReturnValue(undefined);
    const query = jest.spyOn(db, 'query');
    try {
      await new OutboxRetentionService(db, config).prune();
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });

  it.each(['', '0', '-1', '1.5', '7days', '36501'])(
    'rejects invalid retention %j at startup',
    (days) => {
      const config = new ConfigService({ OUTBOX_RETENTION_DAYS: days });
      expect(() => new OutboxRetentionService(db, config)).toThrow(
        'OUTBOX_RETENTION_DAYS',
      );
    },
  );
});
