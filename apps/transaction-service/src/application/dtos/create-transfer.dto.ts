import { Transform } from 'class-transformer';
import { IsUUID, IsInt, Max, Min, Validate } from 'class-validator';
import type {
  ValidationArguments,
  ValidatorConstraintInterface,
} from 'class-validator';
import { ValidatorConstraint } from 'class-validator';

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

// Runs before validation, so the wallets are compared in canonical form.
const LowercaseUuid = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toLowerCase() : value,
  );

/**
 * Request DTO for initiating a new transfer.
 */
export class CreateTransferDto {
  @LowercaseUuid()
  @IsUUID()
  senderWalletId!: string;

  @LowercaseUuid()
  @IsUUID()
  @Validate(DifferentWalletsConstraint)
  receiverWalletId!: string;

  @IsInt()
  @Min(1, { message: 'amount must be a positive integer' })
  @Max(Number.MAX_SAFE_INTEGER)
  amount!: number;
}
