import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ConfigModule } from '@nestjs/config';
import { GraphQLISODateTime } from '@nestjs/graphql';
import { Test } from '@nestjs/testing';
import { AddressInfo, createServer, Server, Socket } from 'net';
import { cacheConnection, RedisCacheModule } from './redis-cache.module';
import { deserializeCache, serializeCache } from './redis-keyv.store';

/** A small server that speaks the Redis protocol, so the test uses the real client. */
class FakeRedis {
  data = new Map<string, string>();
  commands: string[][] = [];
  private sockets = new Set<Socket>();
  private server: Server = createServer((socket) => {
    this.sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      const lines = chunk.toString().split('\r\n');
      for (let i = 0; lines[i]?.startsWith('*'); ) {
        const count = Number(lines[i].slice(1));
        const args = Array.from({ length: count }, (_, n) => lines[i + 2 + n * 2]);
        i += 1 + count * 2;
        socket.write(this.reply(args));
      }
    });
  });

  private reply(args: string[]): string {
    this.commands.push(args);
    const [name, key, value] = args;
    const bulk = (v?: string) => (v === undefined ? '$-1\r\n' : `$${Buffer.byteLength(v)}\r\n${v}\r\n`);
    switch (name.toLowerCase()) {
      case 'get': return bulk(this.data.get(key));
      case 'set': this.data.set(key, value); return '+OK\r\n';
      case 'del': return `:${args.slice(1).filter((k) => this.data.delete(k)).length}\r\n`;
      case 'scan': {
        const keys = [...this.data.keys()].filter((k) => k.startsWith(args[3].replace('*', '')));
        return `*2\r\n${bulk('0')}*${keys.length}\r\n${keys.map(bulk).join('')}`;
      }
      case 'info': return bulk('redis_version:7.0.0');
      default: return '+OK\r\n';
    }
  }

  async start(): Promise<number> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    return (this.server.address() as AddressInfo).port;
  }

  async stop() {
    this.sockets.forEach((s) => s.destroy());
    await new Promise((r) => this.server.close(r));
  }
}

const configOf = (env: object) => ({ get: (k: string, d?: any) => env[k] ?? d }) as any;

const cleanups: (() => Promise<unknown>)[] = [];

async function cacheOn(port: number) {
  const env = { REDIS_HOST: '127.0.0.1', REDIS_PORT: port };
  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, ignoreEnvVars: true, load: [() => env] }),
      RedisCacheModule,
    ],
  }).compile();
  cleanups.push(() => module.close());
  return { module, cache: module.get(CACHE_MANAGER) };
}

describe('RedisCacheModule', () => {
  // Close also after a failed test. An open Redis client keeps Jest alive.
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  it('keeps values in Redis with dates and a TTL, and leaves other keys alone', async () => {
    const redis = new FakeRedis();
    cleanups.push(() => redis.stop());
    const { cache } = await cacheOn(await redis.start());
    // The client connects in the background. Until then each command is a miss.
    for (let i = 0; i < 50 && !redis.commands.some(([c]) => c.toLowerCase() === 'info'); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 50));

    const createdAt = new Date('2026-01-02T03:04:05.678Z');
    await cache.set('t1:tweets', [{ id: '1', createdAt, text: 'Gol! ⚽' }]);
    const set = redis.commands.find(([c]) => c.toLowerCase() === 'set')!;
    expect(set[1]).toBe('cache:t1:tweets');
    expect(set[3].toUpperCase()).toBe('PX');
    expect(Number(set[4])).toBe(60000);

    const [tweet] = (await cache.get('t1:tweets')) as any[];
    expect(tweet).toEqual({ id: '1', createdAt, text: 'Gol! ⚽' });
    expect(GraphQLISODateTime.serialize(tweet.createdAt)).toBe('2026-01-02T03:04:05.678Z');

    await cache.del('t1:tweets');
    expect(await cache.get('t1:tweets')).toBeNull();

    redis.data.set('bull:queue', 'job');
    await cache.set('a', 1);
    await cache.clear();
    expect([...redis.data.keys()]).toEqual(['bull:queue']);
  });

  it('gives a miss at once when Redis is down', async () => {
    const redis = new FakeRedis();
    const port = await redis.start();
    await redis.stop();
    const { cache } = await cacheOn(port);
    const start = Date.now();
    await expect(cache.get('a')).resolves.toBeNull();
    await cache.set('a', 1);
    await cache.del('a');
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('REDIS_URL wins over REDIS_HOST, and a broken one does not', () => {
    expect(cacheConnection(configOf({ REDIS_URL: 'redis://:p@h:1', REDIS_HOST: 'x' }))).toBe('redis://:p@h:1');
    expect(cacheConnection(configOf({ REDIS_URL: 'broken', REDIS_HOST: 'http://x:7' }))).toMatchObject({ host: 'x', port: 7 });
  });
});

describe('cache serializer', () => {
  it('keeps nested dates and leaves date-like text alone', () => {
    const value = { a: [{ at: new Date(5) }], text: '2026-01-02T03:04:05.678Z', none: null };
    expect(deserializeCache(serializeCache(value))).toEqual(value);
  });
});
