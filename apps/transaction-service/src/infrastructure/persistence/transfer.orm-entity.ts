import {
  Entity,
  PrimaryColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Expose } from 'class-transformer';
import {
  bigIntTransformer,
  type Money,
  type TransferId,
  type WalletId,
} from '@app/common';
import { TransferStatus } from '../../domain/entities/transfer.entity';

@Entity('transfers')
export class TransferOrmEntity {
  @PrimaryColumn('uuid', { name: 'transfer_id' })
  @Expose()
  transferId!: TransferId;

  @Column('uuid', { name: 'sender_wallet_id' })
  @Expose()
  senderWalletId!: WalletId;

  @Column('uuid', { name: 'receiver_wallet_id' })
  @Expose()
  receiverWalletId!: WalletId;

  @Column('bigint', { transformer: bigIntTransformer })
  @Expose()
  amount!: Money;

  @Column({
    type: 'varchar',
    length: 20,
    default: TransferStatus.PENDING,
  })
  @Expose()
  status!: TransferStatus;

  @Column('varchar', { name: 'failure_reason', length: 255, nullable: true })
  @Expose()
  failureReason!: string | null;

  @Column({ name: 'timeout_at', type: 'timestamptz' })
  @Expose()
  timeoutAt!: Date;

  // Nullable for additive upgrades; the scheduler falls back to timeout_at.
  @Column({ name: 'next_recovery_at', type: 'timestamptz', nullable: true })
  nextRecoveryAt!: Date | null;

  @Column({ name: 'recovery_attempts', type: 'integer', default: 0 })
  recoveryAttempts!: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  @Expose()
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  @Expose()
  updatedAt!: Date;
}
