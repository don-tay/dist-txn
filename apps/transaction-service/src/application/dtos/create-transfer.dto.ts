import {
  parseMoney,
  parseWalletId,
  type Money,
  type WalletId,
} from '@app/common';
import { Validate } from 'class-validator';
import type {
  ValidationArguments,
  ValidatorConstraintInterface,
} from 'class-validator';
import { ValidatorConstraint } from 'class-validator';
import { ParseWith } from './parse-with.decorator';

@ValidatorConstraint({ name: 'differentWallets', async: false })
class DifferentWalletsConstraint implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    const obj = args.object as CreateTransferDto;
    return obj.senderWalletId !== obj.receiverWalletId;
  }

  defaultMessage(): string {
    return 'senderWalletId and receiverWalletId must be different';
  }
}

/**
 * Request DTO for initiating a new transfer.
 */
export class CreateTransferDto {
  @ParseWith(parseWalletId)
  senderWalletId!: WalletId;

  @ParseWith(parseWalletId)
  @Validate(DifferentWalletsConstraint)
  receiverWalletId!: WalletId;

  @ParseWith(parseMoney)
  amount!: Money;
}
