import { Module, Global, Logger } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { RedisOptions } from 'ioredis';
import { getQueueConfig } from '../queue/queue.config';
import { createRedisKeyv } from './redis-keyv.store';

const DEFAULT_TTL_MS = 60 * 1000;

/** REDIS_URL wins (redis://:password@host:port). Else the REDIS_HOST settings of the queues. */
export function cacheConnection(configService: ConfigService): string | RedisOptions {
  const redisUrl = configService.get<string>('REDIS_URL');
  if (redisUrl) {
    if (/^rediss?:\/\//.test(redisUrl) && URL.canParse(redisUrl)) return redisUrl;
    new Logger('RedisCacheModule').error('REDIS_URL is not valid. The cache uses REDIS_HOST.');
  }
  const { host, port, password } = getQueueConfig(configService).connection as RedisOptions;
  return { host, port, password };
}

@Global()
@Module({
  imports: [
    CacheModule.registerAsync({
      imports: [ConfigModule],
      // The option is "stores". Version 3 ignores "store" and uses the memory of the process.
      useFactory: (configService: ConfigService) => ({
        stores: [createRedisKeyv(cacheConnection(configService), DEFAULT_TTL_MS)],
        ttl: DEFAULT_TTL_MS,
      }),
      inject: [ConfigService],
    }),
  ],
  exports: [CacheModule],
})
export class RedisCacheModule {}
