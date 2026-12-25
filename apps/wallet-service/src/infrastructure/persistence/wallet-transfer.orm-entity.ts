import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import { bigIntTransformer } from '@app/common';
import { WalletTransferStatus } from '../../domain/entities/wallet-transfer';

@Entity('wallet_transfers')
export class WalletTransferOrmEntity {
  @PrimaryColumn('uuid', { name: 'transfer_id' })
  transferId!: string;

  @Column('uuid', { name: 'sender_wallet_id' })
  senderWalletId!: string;

  @Column('uuid', { name: 'receiver_wallet_id' })
  receiverWalletId!: string;

  @Column('bigint', { transformer: bigIntTransformer })
  amount!: number;

  @Column('varchar', { length: 20 })
  status!: WalletTransferStatus;

  @Column('text', { name: 'failure_reason', nullable: true })
  failureReason!: string | null;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
