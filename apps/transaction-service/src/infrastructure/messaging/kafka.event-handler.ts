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

const RETRY_DELAY_MS = 250;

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
    await this.commit(context, WalletResultAction.ACKNOWLEDGE);
  }

  private async applyWalletResult(
    context: KafkaContext,
    transferId: string,
    apply: (transfer: Transfer) => WalletTransition,
  ): Promise<void> {
    await context.getHeartbeat()();
    const action = await this.transfers.applyWalletResult(transferId, apply);
    await this.commit(context, action);
  }

  private async commit(
    context: KafkaContext,
    action: WalletResultAction,
  ): Promise<void> {
    const consumer = context.getConsumer();
    const topic = context.getTopic();
    const partition = context.getPartition();
    const offset = context.getMessage().offset;
    // Kafka stores the next offset to read. Pin retries even for a new group
    // with no prior commit, so a restart cannot skip the first credit.
    await consumer.commitOffsets([
      {
        topic,
        partition,
        offset:
          action === WalletResultAction.RETRY
            ? offset
            : (BigInt(offset) + 1n).toString(),
      },
    ]);
    if (action === WalletResultAction.RETRY) {
      // Seek discards the rest of this batch. Other partitions can still fetch
      // wallet.debited while this one waits.
      const target = [{ topic, partitions: [partition] }];
      consumer.seek({ topic, partition, offset });
      consumer.pause(target);
      setTimeout(() => {
        // KafkaJS retains pauses across rebalances, even while unassigned.
        try {
          consumer.resume(target);
        } catch (error) {
          // A stopped consumer cannot resume. Its successor uses the pinned offset.
          this.logger.warn(
            `Cannot resume ${topic}[${String(partition)}] at ${offset}: ${String(error)}`,
          );
        }
      }, RETRY_DELAY_MS).unref();
    }
  }
}
