jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));
// The vector database and LLM code load ESM-only packages. These tests do not use them.
jest.mock('./vector-db.service', () => ({ VectorDbService: class {} }));
jest.mock('./llm.service', () => ({ LLMService: class {}, LLMTypes: { OPENAI: 'openai' } }));

import { DataSource } from 'typeorm';
import { join } from 'path';
import { AIInsightsResolver } from './ai-insights.resolver';
import { AIInsightsService } from './ai-insights.service';
import { Tweet } from '../entities/tweet.entity';
import { TweetMonitoredProfile } from '../entities/tweet-monitored-profile.entity';
import { findLatestTweets } from '../tweets/latest-tweets.query';

describe('reindexAllTweets', () => {
  const service = { reindexTenantTweets: jest.fn() };
  const access = { accessFor: jest.fn() };
  const resolver = new AIInsightsResolver(service as any, {} as any, {} as any, access as any);
  const user = { id: 'u1', tenantId: 't1' } as any;

  beforeEach(() => jest.clearAllMocks());

  it('refuses a person who does not reach all branches', async () => {
    access.accessFor.mockResolvedValue(['w1']);
    await expect(resolver.reindexAllTweets(user, undefined as any)).rejects.toThrow('Only an admin');
    expect(service.reindexTenantTweets).not.toHaveBeenCalled();
  });

  it('queues only the tenant of the admin', async () => {
    access.accessFor.mockResolvedValue('all');
    await expect(resolver.reindexAllTweets(user, undefined as any)).resolves.toBe(true);
    expect(service.reindexTenantTweets).toHaveBeenCalledWith('t1');
  });
});

/** Builds the SQL from the real entities, so a removed relation fails here and not in production. */
describe('tweet queries', () => {
  let dataSource: DataSource;
  let sql: string[];

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      entities: [join(__dirname, '..', '**', '*.entity.ts')],
    });
    await (dataSource as any).buildMetadatas();
  });

  beforeEach(() => {
    sql = [];
    const runner: any = {
      query: async (text: string) => {
        sql.push(text);
        return { records: [], raw: [] };
      },
      release: async () => undefined,
      connection: dataSource,
      manager: dataSource.manager,
    };
    jest.spyOn(dataSource, 'createQueryRunner').mockReturnValue(runner);
  });

  it('analyzeTrends reads the tenant through the link table', async () => {
    const service = new AIInsightsService(
      dataSource.getRepository(Tweet), dataSource.getRepository(TweetMonitoredProfile),
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    );
    await service.analyzeTrends({ timeRange: '7d', minEngagement: 100, tenantId: 't1', workspaceId: 'w1' });
    expect(sql[0]).toContain('EXISTS (SELECT 1 FROM "tweet_monitored_profiles" "link"');
    expect(sql[0]).toContain('"profile"."tenantId" =');
  });

  it('findLatestTweets sorts and limits in the database', async () => {
    await findLatestTweets(dataSource.getRepository(Tweet), ['p1', 'p2'], { limit: 50, offset: 10 });
    expect(sql[0]).toContain('ORDER BY "tweet"."createdAt" DESC');
    expect(sql[0]).toMatch(/LIMIT 50 OFFSET 10$/);
  });

  it('findLatestTweets makes no query without profiles', async () => {
    await expect(findLatestTweets(dataSource.getRepository(Tweet), [], { limit: 50 })).resolves.toEqual([]);
    expect(sql).toEqual([]);
  });
});
