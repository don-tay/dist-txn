import { Inject, Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  TRANSFER_REPOSITORY,
  type TransferRepository,
} from '../../domain/repositories/transfer.repository';

const RECOVERY_BATCH_SIZE = 100;
const RECOVERY_RETRY_MS = 10_000;

@Injectable()
export class SagaTimeoutService {
  constructor(
    @Inject(TRANSFER_REPOSITORY)
    private readonly transferRepository: TransferRepository,
  ) {}

  @Cron(CronExpression.EVERY_10_SECONDS)
  async handleStuckTransfers(): Promise<void> {
    await this.transferRepository.requestDueRecoveries(
      RECOVERY_BATCH_SIZE,
      RECOVERY_RETRY_MS,
    );
  }
}
