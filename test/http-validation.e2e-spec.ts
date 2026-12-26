import { httpValidationPipes } from '@app/common';
import { jest } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { TransferService } from '../apps/transaction-service/src/application/services/transfer.service';
import { TransferController } from '../apps/transaction-service/src/interface/http/transfer.controller';
import { WalletService } from '../apps/wallet-service/src/application/services/wallet.service';
import { WalletController } from '../apps/wallet-service/src/interface/http/wallet.controller';

describe('HTTP request depth', () => {
  let app: INestApplication;
  const create = jest.fn();

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [TransferController, WalletController],
      providers: [
        { provide: TransferService, useValue: { createTransfer: create } },
        { provide: WalletService, useValue: { createWallet: create } },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(...httpValidationPipes());
    await app.init();
  });

  afterAll(async () => app.close());

  describe.each([
    ['/wallets', 'userId', 'userId must be a UUID'],
    ['/transfers', 'amount', 'amount: Amount must be a positive safe integer'],
  ])('%s', (path, field, message) => {
    it.each([
      ['objects', '{"x":', '}'],
      ['arrays', '[', ']'],
    ])('checks the 32-level boundary for %s', async (_, open, close) => {
      // Send raw JSON so the test client never recursively serializes the input.
      const post = (levels: number, key: string) =>
        request(app.getHttpServer())
          .post(path)
          .type('json')
          .send(
            `{"${key}":${open.repeat(levels - 1)}null${close.repeat(levels - 1)}}`,
          )
          .expect(400);
      expect((await post(32, field)).body.message).toContain(message);
      for (const response of [
        await post(33, field),
        await post(6000, 'extra'),
      ]) {
        expect(response.body.message).toBe(
          'Request body exceeds 32 levels of nesting',
        );
      }
      expect(create).not.toHaveBeenCalled();
    });
  });
});
