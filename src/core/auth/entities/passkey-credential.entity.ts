import {
  BaseEntity,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity('passkey_credentials')
@Index('IDX_passkey_credentials_credential_id', ['credentialId'], { unique: true })
@Index('IDX_passkey_credentials_user_id', ['userId'])
export class PasskeyCredential extends BaseEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'credential_id', type: 'varchar', length: 512, unique: true })
  credentialId: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'public_key', type: 'text' })
  publicKey: string;

  @Column({ name: 'counter', type: 'bigint', default: 0 })
  counter: string;

  @Column({ name: 'transports', type: 'jsonb', default: () => "'[]'" })
  transports: string[];

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'last_used_at', type: 'timestamptz', nullable: true })
  lastUsedAt: Date | null;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}