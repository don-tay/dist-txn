import {
  KAFKA_TOPICS,
  type KafkaTopic,
  type WalletCreditFailedEvent,
  type WalletCreditedEvent,
  type WalletDebitFailedEvent,
  type WalletDebitedEvent,
  type WalletRefundedEvent,
} from '@app/common';
import { Controller, Logger } from '@nestjs/common';
import {
  Ctx,
  EventPattern,
  KafkaContext,
  KafkaRetriableException,
  Payload,
} from '@nestjs/microservices';
import {
  TransferService,
  WalletResultAction,
} from '../../application/services/transfer.service';
import type {
  Transfer,
  WalletTransition,
} from '../../domain/entities/transfer.entity';

@Controller()
export class KafkaEventHandler {
  private readonly logger = new Logger(KafkaEventHandler.name);

  constructor(private readonly transfers: TransferService) {}

  @EventPattern<KafkaTopic>(KAFKA_TOPICS.WALLET_DEBITED)
  async handleWalletDebited(
    @Payload() event: WalletDebitedEvent,
    @Ctx() context: KafkaContext,
  ): Promise<void> {
    await this.applyWalletResult(context, event.transferId, (transfer) =>
      transfer.recordDebit(),
    );
  }

  @EventPattern<KafkaTopic>(KAFKA_TOPICS.WALLET_DEBIT_FAILED)
  async handleWalletDebitFailed(
    @Payload() event: WalletDebitFailedEvent,
    @Ctx() context: KafkaContext,
  ): Promise<void> {
    await this.applyWalletResult(context, event.transferId, (transfer) =>
      transfer.rejectDebit(event.reason),
    );
  }

  @EventPattern<KafkaTopic>(KAFKA_TOPICS.WALLET_CREDITED)
  async handleWalletCredited(
    @Payload() event: WalletCreditedEvent,
    @Ctx() context: KafkaContext,
  ): Promise<void> {
    await this.applyWalletResult(context, event.transferId, (transfer) =>
      transfer.recordCredit(),
    );
  }

  @EventPattern<KafkaTopic>(KAFKA_TOPICS.WALLET_CREDIT_FAILED)
  async handleWalletCreditFailed(
    @Payload() event: WalletCreditFailedEvent,
    @Ctx() context: KafkaContext,
  ): Promise<void> {
    await this.applyWalletResult(context, event.transferId, (transfer) =>
      transfer.rejectCredit(event.reason),
    );
  }

  @EventPattern<KafkaTopic>(KAFKA_TOPICS.WALLET_REFUNDED)
  async handleWalletRefunded(
    @Payload() event: WalletRefundedEvent,
    @Ctx() context: KafkaContext,
  ): Promise<void> {
    await context.getHeartbeat()();
    this.logger.debug(`Received wallet.refunded: ${JSON.stringify(event)}`);
  }

  private async applyWalletResult(
    context: KafkaContext,
    transferId: string,
    apply: (transfer: Transfer) => WalletTransition,
  ): Promise<void> {
    await context.getHeartbeat()();
    const action = await this.transfers.applyWalletResult(transferId, apply);
    if (action === WalletResultAction.RETRY) {
      // Kafka resumes at the committed offset. Keep this message as the next
      // one even if the group restarts before its first successful delivery.
      await context.getConsumer().commitOffsets([
        {
          topic: context.getTopic(),
          partition: context.getPartition(),
          offset: context.getMessage().offset,
        },
      ]);
      // Waiting here would prevent this consumer from processing wallet.debited.
      throw new KafkaRetriableException(
        `Retry wallet result for transfer ${transferId}`,
      );
    }
  }
}
