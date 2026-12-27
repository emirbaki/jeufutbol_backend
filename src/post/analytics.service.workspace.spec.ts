jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

import { AnalyticsService, isRefreshDue } from './analytics.service';

describe('AnalyticsService workspaces', () => {
  let published: { find: jest.Mock };
  let credentials: { listCredentials: jest.Mock; getTenantCredentials: jest.Mock; getDecryptedAccessToken: jest.Mock };
  let svc: AnalyticsService;

  beforeEach(() => {
    published = { find: jest.fn().mockResolvedValue([]) };
    credentials = {
      listCredentials: jest.fn().mockResolvedValue([]),
      getTenantCredentials: jest.fn().mockResolvedValue([]),
      getDecryptedAccessToken: jest.fn(),
    };
    const settings = { findOne: jest.fn().mockResolvedValue({ id: 's1', tenantId: 't1' }) };
    svc = new AnalyticsService({ find: jest.fn().mockResolvedValue([]) } as any, settings as any, published as any, credentials as any, {} as any);
  });

  it('getAnalyticsData filters published posts by the post workspace', async () => {
    await svc.getAnalyticsData('t1', '7days', 'w2');
    const where = published.find.mock.calls[0][0].where;
    expect(where.tenantId).toBe('t1');
    expect(where.post).toEqual({ workspaceId: 'w2' });
  });

  it('getFollowerCounts uses the accounts of the workspace', async () => {
    await svc.getFollowerCounts('t1', 'w2');
    expect(credentials.getTenantCredentials).not.toHaveBeenCalled();
    expect(credentials.listCredentials).toHaveBeenCalledWith('t1', { workspaceId: 'w2', platform: 'instagram' });
  });
});

describe('analytics refresh', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const ago = (days: number) => new Date(Date.now() - days * DAY);

  it.each([
    ['a new post', ago(5), ago(0), true],
    ['an old post with a record of this week', ago(60), ago(2), false],
    ['an old post with a record of last week', ago(60), ago(8), true],
    ['an old post without a record', ago(60), undefined, true],
    ['a very old post without a record', ago(120), undefined, false],
  ])('%s', (_name, publishedAt, lastFetch, due) => {
    expect(isRefreshDue(publishedAt, lastFetch)).toBe(due);
  });

  it('runs once for a tenant at a time, also after an error', async () => {
    const svc = new AnalyticsService({} as any, {} as any, {} as any, {} as any, {} as any);
    const run = jest.spyOn(svc as any, 'refreshDuePosts').mockRejectedValueOnce(new Error('down')).mockResolvedValue(undefined);
    const first = svc.refreshTenantAnalytics('t1').catch(() => undefined);
    await svc.refreshTenantAnalytics('t1');
    expect(run).toHaveBeenCalledTimes(1);
    await first;
    await svc.refreshTenantAnalytics('t1');
    expect(run).toHaveBeenCalledTimes(2);
  });
});
