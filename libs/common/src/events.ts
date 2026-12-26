/**
 * Event DTOs for Kafka messaging in the saga choreography.
 * All events follow the same pattern with required fields for correlation and tracing.
 *
 * Events carry full transfer context where needed for saga continuation.
 */

// Optional only for reading legacy backlog; new monetary producers always set 2.
export interface MonetaryEvent {
  readonly protocolVersion?: 2;
}

export interface TransferInitiatedEvent extends MonetaryEvent {
  readonly transferId: string;
  readonly senderWalletId: string;
  readonly receiverWalletId: string;
  readonly amount: number;
  readonly timestamp: string;
}

export interface WalletDebitedEvent extends MonetaryEvent {
  readonly transferId: string;
  readonly walletId: string;
  readonly amount: number;
  /** Receiver wallet ID for saga continuation to credit step */
  readonly receiverWalletId: string;
  readonly timestamp: string;
}

export interface WalletDebitFailedEvent extends MonetaryEvent {
  readonly transferId: string;
  readonly walletId: string;
  readonly reason: string;
  readonly timestamp: string;
}

export interface WalletCreditedEvent extends MonetaryEvent {
  readonly transferId: string;
  readonly walletId: string;
  readonly amount: number;
  readonly timestamp: string;
}

export interface WalletCreditFailedEvent extends MonetaryEvent {
  readonly transferId: string;
  readonly walletId: string;
  readonly reason: string;
  /** Sender wallet ID for compensation/refund */
  readonly senderWalletId: string;
  /** Amount for compensation/refund */
  readonly amount: number;
  readonly timestamp: string;
}

export interface WalletRefundedEvent extends MonetaryEvent {
  readonly transferId: string;
  readonly walletId: string;
  readonly amount: number;
  readonly timestamp: string;
}

export interface TransferCompletedEvent {
  readonly transferId: string;
  readonly timestamp: string;
}

export interface TransferFailedEvent {
  readonly transferId: string;
  readonly reason: string;
  readonly timestamp: string;
}

export interface TransferRecoveryRequestedEvent extends TransferInitiatedEvent {
  readonly protocolVersion: 2;
}

export interface WalletTransferRecoveredEvent extends MonetaryEvent {
  readonly protocolVersion: 2;
  readonly transferId: string;
  readonly status: 'COMPLETED' | 'FAILED';
  readonly reason: string | null;
  readonly timestamp: string;
}
