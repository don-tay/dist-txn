import {
  KAFKA_TOPICS,
  type KafkaTopic,
  type WalletCreditFailedEvent,
  type WalletCreditedEvent,
  type WalletDebitFailedEvent,
  type WalletDebitedEvent,
  type WalletRefundedEvent,
  type MonetaryEvent,
  type WalletTransferRecoveredEvent,
} from '@app/common';
import { Controller, Logger } from '@nestjs/common';
import {
  Ctx,
  EventPattern,
  KafkaContext,
  Payload,
} from '@nestjs/microservices';
import { TransferService } from '../../application/services/transfer.service';
import {
  type Transfer,
  TransferStatus,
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
    await this.applyWalletResult(context, event, (transfer) =>
      transfer.recordDebit(),
    );
  }

  @EventPattern<KafkaTopic>(KAFKA_TOPICS.WALLET_DEBIT_FAILED)
  async handleWalletDebitFailed(
    @Payload() event: WalletDebitFailedEvent,
    @Ctx() context: KafkaContext,
  ): Promise<void> {
    await this.applyWalletResult(context, event, (transfer) =>
      transfer.rejectDebit(event.reason),
    );
  }

  @EventPattern<KafkaTopic>(KAFKA_TOPICS.WALLET_CREDITED)
  async handleWalletCredited(
    @Payload() event: WalletCreditedEvent,
    @Ctx() context: KafkaContext,
  ): Promise<void> {
    await this.applyWalletResult(context, event, (transfer) =>
      transfer.recordCredit(),
    );
  }

  @EventPattern<KafkaTopic>(KAFKA_TOPICS.WALLET_CREDIT_FAILED)
  async handleWalletCreditFailed(
    @Payload() event: WalletCreditFailedEvent,
    @Ctx() context: KafkaContext,
  ): Promise<void> {
    await this.applyWalletResult(context, event, (transfer) =>
      transfer.rejectCredit(event.reason),
    );
  }

  @EventPattern<KafkaTopic>(KAFKA_TOPICS.WALLET_TRANSFER_RECOVERED)
  async handleWalletTransferRecovered(
    @Payload() event: WalletTransferRecoveredEvent,
    @Ctx() context: KafkaContext,
  ): Promise<void> {
    await this.applyWalletResult(context, event, (transfer) => {
      const expectedStatus =
        event.status === 'COMPLETED'
          ? TransferStatus.COMPLETED
          : TransferStatus.FAILED;
      if (
        (transfer.state.status === TransferStatus.COMPLETED ||
          transfer.state.status === TransferStatus.FAILED) &&
        transfer.state.status !== expectedStatus
      ) {
        this.logger.error(`Conflicting wallet outcome for ${event.transferId}`);
      }
      return transfer.recordRecovery(event);
    });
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
    event: MonetaryEvent & { readonly transferId: string },
    apply: (transfer: Transfer) => Transfer | null,
  ): Promise<void> {
    await context.getHeartbeat()();
    if (event.protocolVersion !== 2) {
      this.logger.warn(
        `Legacy result ignored for ${event.transferId}; awaiting recovery`,
      );
      return;
    }
    await this.transfers.applyWalletResult(event.transferId, apply);
  }
}
