import { parseTransferId, type TransferId } from '@app/common';
import { ParseWith } from './parse-with.decorator';

export class GetTransferParams {
  @ParseWith(parseTransferId)
  transferId!: TransferId;
}
