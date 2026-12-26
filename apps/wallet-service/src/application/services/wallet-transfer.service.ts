import { Injectable } from '@nestjs/common';
import {
  InvalidValueError,
  KAFKA_TOPICS,
  parseTransferId,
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
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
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

const RECOVERY_FAILURE_NAMESPACE = 'b0d2ff0a-6c1e-4a57-9d43-3f0c8a7e5b12';

function sortJsonKeys(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const fields = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(fields)
      .sort()
      .map((key) => [key, fields[key]]),
  );
}

/** The same for every retry of one failure, so retries share a DLQ entry. */
function recoveryFailureId(event: unknown, error: Error): string {
  // Spreading a tombstone or scalar into a record would erase its identity.
  if (event === null || typeof event !== 'object' || Array.isArray(event)) {
    return uuidv5(
      JSON.stringify([error.message, typeof event, event], sortJsonKeys),
      RECOVERY_FAILURE_NAMESPACE,
    );
  }
  const payload = event as Record<string, unknown>;
  try {
    parseTransferId(payload['transferId']);
  } catch (cause) {
    if (!(cause instanceof InvalidValueError)) throw cause;
    // Without a usable ID, even unexpected fields may distinguish requests.
    const evidence = { ...payload };
    delete evidence['timestamp'];
    return uuidv5(
      JSON.stringify([error.message, evidence], sortJsonKeys),
      RECOVERY_FAILURE_NAMESPACE,
    );
  }

  // Keep the existing field order for normal requests. Only nested objects
  // need sorting, since malformed fields can arrive in any key order.
  const identity = {
    reason: error.message,
    transferId: payload['transferId'],
    senderWalletId: payload['senderWalletId'],
    receiverWalletId: payload['receiverWalletId'],
    amount: payload['amount'],
    protocolVersion: payload['protocolVersion'],
  };
  return uuidv5(
    JSON.stringify(identity, (key, value: unknown) =>
      value === identity ? value : sortJsonKeys(key, value),
    ),
    RECOVERY_FAILURE_NAMESPACE,
  );
}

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
    cause: unknown,
    attempts: number,
  ) {
    const payload: Record<string, unknown> = { ...event };
    const error = cause instanceof Error ? cause : new Error(String(cause));
    // Only recovery repeats on a schedule. Other entries stay separate: they are
    // audit evidence, and a refund entry can be replayed on its own.
    const id =
      topic === KAFKA_TOPICS.TRANSFER_RECOVERY_REQUESTED
        ? recoveryFailureId(event, error)
        : uuidv7();
    await this.dlq.routeToDlq(topic, payload, error, attempts, id);
  }
}
