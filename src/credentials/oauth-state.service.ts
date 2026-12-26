import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import Redis from 'ioredis';
import { PlatformName } from '../entities/credential.entity';
import { getQueueConfig } from '../queue/queue.config';

export interface OAuthStateData {
  userId: string;
  tenantId: string;
  workspaceId: string;
  platform: PlatformName;
  credentialName?: string;
  frontendUrl: string;
  /** The PKCE verifier. Only X uses it. */
  codeVerifier?: string;
}

const TTL_SECONDS = 10 * 60;

/**
 * Keeps the data of an open OAuth flow on the server. The browser sees only a
 * random key, so it cannot change the tenant or the user.
 * This is a direct Redis client, because the app cache hides Redis errors and
 * cannot read and delete a key in one step.
 */
@Injectable()
export class OAuthStateService implements OnModuleDestroy {
  private readonly logger = new Logger(OAuthStateService.name);
  private readonly redis: Redis;

  constructor(configService: ConfigService) {
    const { host, port, password } = getQueueConfig(configService).connection as any;
    this.redis = new Redis({
      host,
      port,
      password,
      lazyConnect: true,
      connectTimeout: 5000,
      // Fail the request when Redis is down. The default waits for 20 retries.
      maxRetriesPerRequest: 1,
    });
    this.redis.on('error', (error) => this.logger.error(`Redis error: ${error.message}`));
  }

  async create(data: OAuthStateData): Promise<string> {
    const state = randomBytes(32).toString('base64url');
    await this.redis.set(this.key(state), JSON.stringify(data), 'EX', TTL_SECONDS);
    return state;
  }

  /** Gives the data once. An unknown, expired or used state gives null. */
  async consume(state: unknown): Promise<OAuthStateData | null> {
    if (typeof state !== 'string' || !state) return null;
    // MULTI makes the read and the delete one step, so two callbacks cannot both succeed.
    const results = await this.redis.multi().get(this.key(state)).del(this.key(state)).exec();
    const value = results?.[0]?.[1] as string | null | undefined;
    return value ? JSON.parse(value) : null;
  }

  onModuleDestroy() {
    this.redis.disconnect();
  }

  private key(state: string): string {
    return `oauth:state:${state}`;
  }
}
