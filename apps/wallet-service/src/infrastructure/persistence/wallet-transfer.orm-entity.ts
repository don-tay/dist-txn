import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import {
  bigIntTransformer,
  type Money,
  type TransferId,
  type WalletId,
} from '@app/common';
import { WalletTransferStatus } from '../../domain/entities/wallet-transfer';

@Entity('wallet_transfers')
export class WalletTransferOrmEntity {
  @PrimaryColumn('uuid', { name: 'transfer_id' })
  transferId!: TransferId;

  @Column('uuid', { name: 'sender_wallet_id' })
  senderWalletId!: WalletId;

  @Column('uuid', { name: 'receiver_wallet_id' })
  receiverWalletId!: WalletId;

  @Column('bigint', { transformer: bigIntTransformer })
  amount!: Money;

  @Column('varchar', { length: 20 })
  status!: WalletTransferStatus;

  @Column('text', { name: 'failure_reason', nullable: true })
  failureReason!: string | null;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
