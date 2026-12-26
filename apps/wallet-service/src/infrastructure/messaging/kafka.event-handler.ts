import { Controller } from '@nestjs/common';
import {
  Ctx,
  EventPattern,
  KafkaContext,
  Payload,
} from '@nestjs/microservices';
import {
  KAFKA_TOPICS,
  type KafkaTopic,
  type TransferInitiatedEvent,
  type TransferRecoveryRequestedEvent,
  type WalletCreditFailedEvent,
  type WalletDebitedEvent,
} from '@app/common';
import { WalletTransferService } from '../../application/services/wallet-transfer.service';

@Controller()
export class KafkaEventHandler {
  constructor(private readonly transfers: WalletTransferService) {}

  @EventPattern<KafkaTopic>(KAFKA_TOPICS.TRANSFER_INITIATED)
  async handleTransferInitiated(
    @Payload() event: TransferInitiatedEvent,
    @Ctx() context: KafkaContext,
  ): Promise<void> {
    await context.getHeartbeat()();
    await this.transfers.initiate(event);
  }

  @EventPattern<KafkaTopic>(KAFKA_TOPICS.WALLET_DEBITED)
  async handleWalletDebited(
    @Payload() event: WalletDebitedEvent,
    @Ctx() context: KafkaContext,
  ): Promise<void> {
    await context.getHeartbeat()();
    await this.transfers.credit(event);
  }

  @EventPattern<KafkaTopic>(KAFKA_TOPICS.WALLET_CREDIT_FAILED)
  async handleWalletCreditFailed(
    @Payload() event: WalletCreditFailedEvent,
    @Ctx() context: KafkaContext,
  ): Promise<void> {
    await context.getHeartbeat()();
    await this.transfers.handleRefund(event);
  }

  @EventPattern<KafkaTopic>(KAFKA_TOPICS.TRANSFER_RECOVERY_REQUESTED)
  async handleRecoveryRequested(
    @Payload() event: TransferRecoveryRequestedEvent,
    @Ctx() context: KafkaContext,
  ): Promise<void> {
    await context.getHeartbeat()();
    await this.transfers.recover(event);
  }
}
