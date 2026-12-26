import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { User } from '../entities/user.entity';
import { Tenant } from './tenant.entity';
import { Workspace } from './workspace.entity';
import { Field, ID, ObjectType } from '@nestjs/graphql';

export enum CredentialType {
  OAUTH2 = 'oauth2',
  API_KEY = 'api_key',
  BEARER_TOKEN = 'bearer_token',
}

export enum PlatformName {
  X = 'x',
  INSTAGRAM = 'instagram',
  FACEBOOK = 'facebook',
  TIKTOK = 'tiktok',
  YOUTUBE = 'youtube',
}

@ObjectType()
@Entity('credentials')
export class Credential {
  @Field(() => ID)
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Field()
  @Column()
  name: string;

  @Field(() => String)
  @Column({ type: 'enum', enum: PlatformName })
  platform: PlatformName;

  @Field(() => String)
  @Column({ type: 'enum', enum: CredentialType })
  type: CredentialType;

  @Field(() => String)
  @Column({ type: 'uuid' })
  userId: string;

  // The four secret columns have no @Field, so GraphQL cannot return them.
  @Column({ type: 'text' })
  encryptedData: string;

  @Column({ type: 'text', nullable: true })
  refreshToken: string | null;

  @Column({ type: 'text', nullable: true })
  accessToken: string | null;

  @Column({ type: 'text', nullable: true })
  accessSecret: string | null;

  @Field(() => Date, { nullable: true })
  @Column({ type: 'timestamptz', nullable: true })
  tokenExpiresAt: Date | null;

  /** Set when the token cannot be refreshed and a person must connect the account again. */
  @Field(() => Date, { nullable: true })
  @Column({ type: 'timestamptz', nullable: true })
  reauthRequiredAt: Date | null;

  /** A short reason with no token in it. */
  @Field(() => String, { nullable: true })
  @Column({ type: 'text', nullable: true })
  lastRefreshError: string | null;

  @Field(() => String, { nullable: true })
  @Column({ type: 'text', nullable: true })
  accountId: string | null;

  @Field(() => String, { nullable: true })
  @Column({ type: 'text', nullable: true })
  accountName: string | null;

  @Field(() => String, { nullable: true })
  @Column({ type: 'text', nullable: true })
  accountImage: string | null;

  @Field()
  @Column({ default: true })
  isActive: boolean;

  @Field(() => String, { nullable: true })
  @Column({ type: 'jsonb', nullable: true })
  metadata?: Record<string, any>;

  @Field()
  @CreateDateColumn()
  createdAt: Date;

  @Field()
  @UpdateDateColumn()
  updatedAt: Date;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: User;

  @Field(() => String, { nullable: true })
  @Column({ type: 'uuid', nullable: true })
  tenantId: string;

  @ManyToOne(() => Tenant, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'tenantId' })
  tenant: Tenant;

  @Field(() => String, { nullable: true })
  @Column({ type: 'uuid', nullable: true })
  workspaceId: string | null;

  @Field(() => Workspace, { nullable: true })
  @ManyToOne(() => Workspace, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'workspaceId' })
  workspace?: Workspace;
}
