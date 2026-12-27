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

  it('searchTweets finds only tweets of the workspace profiles', async () => {
    const profiles = { find: jest.fn() };
    profiles.find
      .mockResolvedValueOnce([{ id: 'mp1', xUsername: 'Club' }])
      .mockResolvedValueOnce([{ id: 'mp1', xUsername: 'Club' }, { id: 'mp9', xUsername: 'club' }]);
    const vector = { search: jest.fn().mockResolvedValue([{ id: 'foreign' }, { id: 'tw1' }]) };
    const tweets = {
      find: jest.fn().mockResolvedValue([{ id: 'tw1', tweetMonitoredProfiles: [{ monitoredProfileId: 'mp1' }] }]),
    };
    const service = new AIInsightsService(
      tweets as any, {} as any, profiles as any, {} as any, vector as any, {} as any, {} as any, {} as any,
    );
    const found = await service.searchTweets('derby', { tenantId: 't1', id: 'w1' }, 10, 0);

    expect(profiles.find.mock.calls[0][0]).toEqual({ where: { tenantId: 't1', workspaceId: 'w1', isActive: true } });
    expect(vector.search).toHaveBeenCalledWith('derby', ['Club', 'club'], 10, 0);
    expect(tweets.find.mock.calls[0][0].where.tweetMonitoredProfiles.monitoredProfileId.value).toEqual(['mp1']);
    expect(found.map((t) => [t.id, t.monitoredProfileId])).toEqual([['tw1', 'mp1']]);
  });

  it('searchTweets does not search for a workspace without profiles', async () => {
    const vector = { search: jest.fn() };
    const service = new AIInsightsService(
      {} as any, {} as any, { find: jest.fn().mockResolvedValue([]) } as any, {} as any, vector as any, {} as any, {} as any, {} as any,
    );
    await expect(service.searchTweets('derby', { tenantId: 't1', id: 'w1' })).resolves.toEqual([]);
    expect(vector.search).not.toHaveBeenCalled();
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
