import {
  KAFKA_TOPICS,
  parseTransferId,
  type KafkaTopic,
  type TransferId,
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
      const status: unknown = event.status;
      if (
        status !== TransferStatus.COMPLETED &&
        status !== TransferStatus.FAILED
      ) {
        this.logger.error(
          `Unconfirmed wallet outcome ignored for ${event.transferId}; awaiting recovery`,
        );
      } else if (
        (transfer.state.status === TransferStatus.COMPLETED ||
          transfer.state.status === TransferStatus.FAILED) &&
        transfer.state.status !== status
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
    event: (MonetaryEvent & { readonly transferId: string }) | null,
    apply: (transfer: Transfer) => Transfer | null,
  ): Promise<void> {
    await context.getHeartbeat()();
    if (event?.protocolVersion !== 2) {
      this.logger.warn(
        `Legacy result ignored for ${String(event?.transferId)}; awaiting recovery`,
      );
      return;
    }
    let transferId: TransferId;
    try {
      transferId = parseTransferId(event.transferId);
    } catch {
      // Redelivery cannot fix the message and would block the partition.
      this.logger.error('Wallet result ignored: malformed transfer ID');
      return;
    }
    await this.transfers.applyWalletResult(transferId, apply);
  }
}
