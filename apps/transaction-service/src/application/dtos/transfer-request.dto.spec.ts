import { BadRequestException, ValidationPipe, type Type } from '@nestjs/common';
import { CreateTransferDto } from './create-transfer.dto';
import { GetTransferParams } from './get-transfer.dto';
import { ParseWith } from './parse-with.decorator';

const id = '01a2ae10-0082-7028-b9d1-2adf68948e9b';
const receiverWalletId = '01a2ae10-0082-7028-b9d1-2adf68948e9c';
const transfer = { senderWalletId: id, receiverWalletId, amount: 500 };

const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});
const receive = (metatype: Type, value: unknown): Promise<unknown> =>
  pipe.transform(value, { type: 'body', metatype });

describe('Transfer request DTOs', () => {
  it('parses valid input into canonical values', async () => {
    expect(
      await receive(CreateTransferDto, {
        ...transfer,
        senderWalletId: id.toUpperCase(),
      }),
    ).toEqual(transfer);
    expect(
      await receive(GetTransferParams, { transferId: id.toUpperCase() }),
    ).toEqual({ transferId: id });
  });

  it.each([undefined, null, '', 'wallet', 7, [id], { id }])(
    'rejects %j as an ID',
    async (value) => {
      for (const field of ['senderWalletId', 'receiverWalletId'])
        await expect(
          receive(CreateTransferDto, { ...transfer, [field]: value }),
        ).rejects.toThrow(BadRequestException);
      await expect(
        receive(GetTransferParams, { transferId: value }),
      ).rejects.toThrow(BadRequestException);
    },
  );

  it.each([undefined, null, 0, -1, 1.5, NaN, '5', [5], {}, 2 ** 53])(
    'rejects %j as an amount',
    async (amount) => {
      await expect(
        receive(CreateTransferDto, { ...transfer, amount }),
      ).rejects.toMatchObject({
        response: {
          message: ['amount: Amount must be a positive safe integer'],
        },
      });
    },
  );

  it('rejects missing fields, unknown fields and one wallet in two spellings', async () => {
    for (const input of [
      {},
      { ...transfer, extra: 1 },
      { ...transfer, receiverWalletId: id.toUpperCase() },
    ])
      await expect(receive(CreateTransferDto, input)).rejects.toThrow(
        BadRequestException,
      );
  });
});

describe('ParseWith', () => {
  it('rejects a parsed value that the parser would not return again', async () => {
    class Dto {
      @ParseWith((value) => Number(value) + 1)
      count!: number;
    }
    await expect(receive(Dto, { count: 1 })).rejects.toMatchObject({
      response: { message: ['count: Invalid value'] },
    });
  });

  it('does not hide unexpected parser errors', async () => {
    class Dto {
      @ParseWith(() => {
        throw new TypeError('Bug');
      })
      count!: number;
    }
    await expect(receive(Dto, { count: 1 })).rejects.toThrow('Bug');
  });
});
