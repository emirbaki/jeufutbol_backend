import { EventEmitter } from 'events';
import { Logger } from '@nestjs/common';
import Redis, { RedisOptions } from 'ioredis';
import Keyv from 'keyv';

const PREFIX = 'cache:';

/**
 * JSON that keeps dates. The GraphQL DateTime type gives null for a date that
 * comes back as a string, so a plain JSON cache would break the queries.
 */
export function serializeCache(value: unknown): string {
  return JSON.stringify(value, function (key, current) {
    // JSON.stringify calls Date.toJSON first. Only this[key] still has the Date.
    const original = this[key];
    if (original instanceof Date) {
      return { $date: Number.isNaN(original.getTime()) ? null : original.toISOString() };
    }
    return current;
  });
}

export function deserializeCache(text: string): any {
  return JSON.parse(text, (_key, value) => {
    if (value && typeof value === 'object' && '$date' in value && Object.keys(value).length === 1) {
      return new Date(value.$date ?? NaN);
    }
    return value;
  });
}

/**
 * A Keyv store on ioredis. A Redis error is a cache miss, never a failed
 * request, because the cache is only a copy of the data.
 */
export class RedisKeyvStore extends EventEmitter {
  opts: Record<string, unknown> = {};
  namespace?: string;
  private readonly logger = new Logger(RedisKeyvStore.name);

  constructor(private readonly redis: Redis) {
    super();
    redis.on('error', (error) => this.logger.error(`Redis error: ${error.message}`));
  }

  async get(key: string): Promise<string | undefined> {
    return this.safe(async () => (await this.redis.get(PREFIX + key)) ?? undefined, undefined);
  }

  async set(key: string, value: string, ttl?: number): Promise<void> {
    await this.safe<unknown>(
      () => (ttl ? this.redis.set(PREFIX + key, value, 'PX', Math.ceil(ttl)) : this.redis.set(PREFIX + key, value)),
      undefined,
    );
  }

  async delete(key: string): Promise<boolean> {
    return this.safe(async () => (await this.redis.del(PREFIX + key)) > 0, false);
  }

  /** Deletes only the cache keys. The queues use the same Redis. */
  async clear(): Promise<void> {
    await this.safe(async () => {
      for await (const keys of this.redis.scanStream({ match: `${PREFIX}*`, count: 100 })) {
        if (keys.length > 0) await this.redis.del(...keys);
      }
    }, undefined);
  }

  async disconnect(): Promise<void> {
    this.redis.disconnect();
  }

  private async safe<T>(work: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await work();
    } catch (error: any) {
      this.logger.debug(`The cache command failed: ${error.message}`);
      return fallback;
    }
  }
}

export function createRedisKeyv(connection: string | RedisOptions, ttl: number): Keyv {
  const options: RedisOptions = {
    connectTimeout: 5000,
    commandTimeout: 2000,
    maxRetriesPerRequest: 1,
    // Fail at once while Redis is down. The default keeps the request waiting.
    enableOfflineQueue: false,
  };
  const redis =
    typeof connection === 'string' ? new Redis(connection, options) : new Redis({ ...connection, ...options });
  return new Keyv({
    store: new RedisKeyvStore(redis) as any,
    ttl,
    useKeyPrefix: false,
    serialize: serializeCache,
    deserialize: deserializeCache,
  });
}
