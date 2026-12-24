import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  TRANSFER_REPOSITORY,
  type TransferRepository,
} from '../../domain/repositories/transfer.repository';

@Injectable()
export class SagaTimeoutService {
  private readonly logger = new Logger(SagaTimeoutService.name);

  constructor(
    @Inject(TRANSFER_REPOSITORY)
    private readonly transferRepository: TransferRepository,
  ) {}

  @Cron(CronExpression.EVERY_10_SECONDS)
  async handleStuckTransfers(): Promise<void> {
    const now = new Date();
    const transfers = await this.transferRepository.findStuckTransfers(now);
    for (const transfer of transfers) {
      try {
        const expired = transfer.expire(now);
        if (expired && (await this.transferRepository.save(expired))) {
          this.logger.warn(
            `Transfer ${transfer.state.transferId} timed out in ${transfer.state.status}`,
          );
        }
      } catch (error) {
        this.logger.error(
          `Failed to recover stuck transfer: ${transfer.state.transferId}`,
          error,
        );
      }
    }
  }
}
