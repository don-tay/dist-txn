import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { v7 as uuidv7 } from 'uuid';
import {
  Transfer,
  WalletResult,
  type WalletTransition,
} from '../../domain/entities/transfer.entity';
import {
  TRANSFER_REPOSITORY,
  type TransferRepository,
} from '../../domain/repositories/transfer.repository';
import {
  CreateTransferResponseDto,
  TransferResponseDto,
} from '../dtos/transfer-response.dto';

const DEFAULT_SAGA_TIMEOUT_MS = 60_000;

export enum WalletResultAction {
  ACKNOWLEDGE = 'ACKNOWLEDGE',
  RETRY = 'RETRY',
}

@Injectable()
export class TransferService {
  private readonly sagaTimeoutMs: number;

  constructor(
    @Inject(TRANSFER_REPOSITORY)
    private readonly transferRepository: TransferRepository,
    configService: ConfigService,
  ) {
    this.sagaTimeoutMs = Number(
      configService.get('SAGA_TIMEOUT_MS', DEFAULT_SAGA_TIMEOUT_MS),
    );
  }

  async createTransfer(
    senderWalletId: string,
    receiverWalletId: string,
    amount: number,
  ): Promise<CreateTransferResponseDto> {
    const createdAt = new Date();
    const transfer = Transfer.initiate({
      transferId: uuidv7(),
      senderWalletId,
      receiverWalletId,
      amount,
      createdAt,
      timeoutAt: new Date(createdAt.getTime() + this.sagaTimeoutMs),
    });
    await this.transferRepository.save(transfer);
    return plainToInstance(CreateTransferResponseDto, transfer.state, {
      excludeExtraneousValues: true,
    });
  }

  async getTransfer(transferId: string): Promise<TransferResponseDto> {
    const transfer = await this.transferRepository.findById(transferId);
    if (!transfer) throw new NotFoundException('Transfer not found');
    return plainToInstance(TransferResponseDto, transfer.state, {
      excludeExtraneousValues: true,
    });
  }

  async applyWalletResult(
    transferId: string,
    apply: (transfer: Transfer) => WalletTransition,
  ): Promise<WalletResultAction> {
    const transfer = await this.transferRepository.findById(transferId);
    if (!transfer) return WalletResultAction.ACKNOWLEDGE;
    const changed = apply(transfer);
    if (changed === WalletResult.IGNORED) return WalletResultAction.ACKNOWLEDGE;
    if (changed === WalletResult.AWAITING_DEBIT)
      return WalletResultAction.RETRY;

    // A competing write won. Redelivery re-evaluates the result against the latest state.
    const saved = await this.transferRepository.save(changed);
    return saved ? WalletResultAction.ACKNOWLEDGE : WalletResultAction.RETRY;
  }
}
