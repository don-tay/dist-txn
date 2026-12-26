import { Injectable } from '@nestjs/common';
import {
  KAFKA_TOPICS,
  type MonetaryEvent,
  type TransferInitiatedEvent,
  type TransferRecoveryRequestedEvent,
  type WalletCreditFailedEvent,
  type WalletDebitedEvent,
} from '@app/common';
import {
  BackOffPolicy,
  Retryable,
  type RetryOptions,
} from 'typescript-retry-decorator';
import {
  parseWalletTransferContext,
  WalletTransferConflict,
} from '../../domain/entities/wallet-transfer';
import { WalletTransferRepository } from '../../infrastructure/persistence/wallet-transfer.repository';
import { DlqService } from '../../infrastructure/messaging/dlq.service';

const REFUND_RETRY = {
  maxAttempts: 3,
  backOffPolicy: BackOffPolicy.ExponentialBackOffPolicy,
  backOff: 100,
  exponentialOption: { maxInterval: 2000, multiplier: 2 },
  useOriginalError: true,
  useConsoleLogger: false,
} satisfies RetryOptions;

@Injectable()
export class WalletTransferService {
  constructor(
    private readonly transfers: WalletTransferRepository,
    private readonly dlq: DlqService,
  ) {}

  async initiate(event: TransferInitiatedEvent): Promise<void> {
    await this.process(KAFKA_TOPICS.TRANSFER_INITIATED, event, () =>
      this.transfers.initiate(parseWalletTransferContext(event)),
    );
  }

  async credit(event: WalletDebitedEvent): Promise<void> {
    await this.process(KAFKA_TOPICS.WALLET_DEBITED, event, () =>
      this.transfers.credit(
        parseWalletTransferContext({
          ...event,
          senderWalletId: event.walletId,
        }),
      ),
    );
  }

  async recover(event: TransferRecoveryRequestedEvent): Promise<void> {
    await this.process(KAFKA_TOPICS.TRANSFER_RECOVERY_REQUESTED, event, () =>
      this.transfers.recover(parseWalletTransferContext(event)),
    );
  }

  async handleRefund(event: WalletCreditFailedEvent): Promise<void> {
    try {
      await this.refund(event);
    } catch (error) {
      await this.quarantine(KAFKA_TOPICS.WALLET_CREDIT_FAILED, event, error, 3);
    }
  }

  /** Shared by Kafka and HTTP replay; refused/legacy replay throws, not success. */
  @Retryable(REFUND_RETRY)
  async refund(event: WalletCreditFailedEvent): Promise<void> {
    this.requireVersion(event);
    await this.transfers.refund(
      parseWalletTransferContext({
        ...event,
        receiverWalletId: event.walletId,
      }),
    );
  }

  private requireVersion(event: MonetaryEvent | null) {
    // Kafka delivers an empty message as null.
    if (event?.protocolVersion !== 2) {
      throw new WalletTransferConflict(
        'Legacy monetary message quarantined: explicit reconciliation required',
      );
    }
  }

  private async process(
    topic: string,
    event: MonetaryEvent,
    operation: () => Promise<void>,
  ) {
    try {
      this.requireVersion(event);
      await operation();
    } catch (error) {
      // The monetary transaction has rolled back before this separate DLQ write.
      // Infrastructure failures must escape for Kafka redelivery, not rejection.
      if (!(error instanceof WalletTransferConflict)) throw error;
      await this.quarantine(topic, event, error, 1);
    }
  }

  private async quarantine(
    topic: string,
    event: MonetaryEvent,
    error: unknown,
    attempts: number,
  ) {
    await this.dlq.routeToDlq(
      topic,
      { ...event },
      error instanceof Error ? error : new Error(String(error)),
      attempts,
    );
  }
}
