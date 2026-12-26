// The entities import code that imports the ESM-only uuid package.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

import { CredentialsService } from './credential.service';
import { TokenRefreshError } from './token-refresh.error';

const DAY = 24 * 60 * 60 * 1000;
const inMs = (ms: number) => new Date(Date.now() + ms);

describe('CredentialsService token refresh', () => {
  let rows: any[];
  let repo: any;
  let refresher: { refresh: jest.Mock };
  let email: { sendReconnectEmail: jest.Mock };
  let oauth: { getAccountInfo: jest.Mock };
  let svc: CredentialsService;
  let newerCopy: any;

  const row = (over: object = {}) => ({
    id: 'c1',
    tenantId: 't1',
    workspaceId: 'w1',
    platform: 'instagram',
    accountId: 'ig1',
    accountName: 'club',
    name: 'Club',
    isActive: true,
    accessToken: 'enc:old',
    refreshToken: null,
    tokenExpiresAt: inMs(9 * DAY),
    reauthRequiredAt: null,
    lastRefreshError: null,
    createdAt: new Date(0),
    user: { email: 'owner@test.dev' },
    ...over,
  });

  beforeEach(() => {
    newerCopy = null;
    const copyOf = (id: string) => {
      const found = rows.find((r) => r.id === id);
      return found ? { ...found } : null;
    };
    repo = {
      find: jest.fn(async () => rows.map((r) => ({ ...r }))),
      findOne: jest.fn(async ({ where }: any) => (where.id ? copyOf(where.id) : newerCopy)),
      save: jest.fn(async (c: any) => {
        const i = rows.findIndex((r) => r.id === c.id);
        if (i >= 0) rows[i] = { ...c };
        return c;
      }),
      update: jest.fn(),
    };
    // Runs the transactions one after another, like the row lock of the database.
    let queue: Promise<unknown> = Promise.resolve();
    repo.manager = {
      transaction: (work: any) => {
        const run = queue.then(() => work({ getRepository: () => repo }));
        queue = run.catch(() => undefined);
        return run;
      },
    };
    refresher = { refresh: jest.fn().mockResolvedValue({ accessToken: 'new', expiresIn: 5184000 }) };
    email = { sendReconnectEmail: jest.fn() };
    oauth = { getAccountInfo: jest.fn() };
    const enc = { encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v.replace('enc:', '') };
    svc = new CredentialsService(repo, enc as any, refresher as any, {} as any, email as any, oauth as any);
  });

  it('the cron refreshes an Instagram token with 9 days left, without a refresh token', async () => {
    rows = [row()];
    await svc.refreshExpiringTokens();
    expect(refresher.refresh).toHaveBeenCalledTimes(1);
    expect(rows[0].accessToken).toBe('enc:new');
    expect(rows[0].tokenExpiresAt.getTime()).toBeGreaterThan(Date.now() + 59 * DAY);
  });

  it('the cron skips an Instagram token with 11 days left', async () => {
    rows = [row({ tokenExpiresAt: inMs(11 * DAY) })];
    await svc.refreshExpiringTokens();
    expect(refresher.refresh).not.toHaveBeenCalled();
  });

  it('the cron query gives Meta 10 days and the others 12 hours', async () => {
    rows = [];
    await svc.refreshExpiringTokens();
    const [meta, others] = repo.find.mock.calls[0][0].where;
    expect(meta.platform.value).toEqual(['instagram', 'facebook']);
    expect(meta.tokenExpiresAt.value.getTime()).toBeCloseTo(Date.now() + 10 * DAY, -4);
    expect(others.platform.value).toEqual(['x', 'tiktok', 'youtube']);
    expect(others.tokenExpiresAt.value.getTime()).toBeCloseTo(Date.now() + DAY / 2, -4);
  });

  it('a permanent error asks for a new connection and sends one email', async () => {
    rows = [row()];
    refresher.refresh.mockRejectedValue(new TokenRefreshError('refused', true));
    await svc.refreshExpiringTokens();
    await svc.refreshExpiringTokens();
    expect(rows[0].reauthRequiredAt).toBeInstanceOf(Date);
    expect(rows[0].lastRefreshError).toBe('refused');
    expect(refresher.refresh).toHaveBeenCalledTimes(1);
    expect(email.sendReconnectEmail).toHaveBeenCalledTimes(1);
    expect(email.sendReconnectEmail).toHaveBeenCalledWith('owner@test.dev', 'instagram', 'club');
  });

  it('a temporary error keeps the account and sends no email', async () => {
    rows = [row()];
    refresher.refresh.mockRejectedValue(new TokenRefreshError('HTTP 500', false));
    await svc.refreshExpiringTokens();
    expect(rows[0].reauthRequiredAt).toBeNull();
    expect(rows[0].lastRefreshError).toBe('HTTP 500');
    expect(email.sendReconnectEmail).not.toHaveBeenCalled();
  });

  it('an expired Instagram token goes to reconnect without a request', async () => {
    rows = [row({ tokenExpiresAt: inMs(-DAY) })];
    await expect(svc.getAccessToken('c1', 't1')).rejects.toThrow('Reconnect the instagram account "club"');
    expect(refresher.refresh).not.toHaveBeenCalled();
    expect(rows[0].reauthRequiredAt).toBeInstanceOf(Date);
  });

  it('an old copy of a reconnected account becomes inactive without an email', async () => {
    rows = [row({ tokenExpiresAt: inMs(-DAY) })];
    newerCopy = { id: 'c2' };
    await svc.refreshExpiringTokens();
    expect(rows[0].isActive).toBe(false);
    expect(rows[0].reauthRequiredAt).toBeNull();
    expect(email.sendReconnectEmail).not.toHaveBeenCalled();
  });

  it('an email failure does not stop the cron', async () => {
    rows = [row({ tokenExpiresAt: inMs(-DAY) }), row({ id: 'c2' })];
    email.sendReconnectEmail.mockRejectedValue(new Error('no email'));
    await svc.refreshExpiringTokens();
    expect(rows[1].accessToken).toBe('enc:new');
  });

  it('two reads at the same time make one provider request', async () => {
    rows = [row({ platform: 'x', refreshToken: 'enc:r', tokenExpiresAt: inMs(-1000) })];
    refresher.refresh.mockResolvedValue({ accessToken: 'new', refreshToken: 'r2', expiresIn: 7200 });
    const tokens = await Promise.all([svc.getAccessToken('c1', 't1'), svc.getAccessToken('c1', 't1')]);
    expect(tokens).toEqual(['new', 'new']);
    expect(refresher.refresh).toHaveBeenCalledTimes(1);
    expect(rows[0].refreshToken).toBe('enc:r2');
  });

  it('a temporary error keeps a token that is still valid', async () => {
    rows = [row({ tokenExpiresAt: inMs(DAY / 2) })];
    refresher.refresh.mockRejectedValue(new TokenRefreshError('HTTP 500', false));
    await expect(svc.getAccessToken('c1', 't1')).resolves.toBe('old');
  });

  it('a row that disappears during the cron is skipped', async () => {
    rows = [];
    repo.find.mockResolvedValue([row()]);
    await expect(svc.refreshExpiringTokens()).resolves.toBeUndefined();
    expect(refresher.refresh).not.toHaveBeenCalled();
  });

  it('the manual refresh works for Instagram and clears the state', async () => {
    rows = [row({ tokenExpiresAt: inMs(30 * DAY), reauthRequiredAt: new Date(), lastRefreshError: 'x' })];
    await svc.refreshAccessToken('c1', 't1');
    expect(rows[0]).toMatchObject({ accessToken: 'enc:new', reauthRequiredAt: null, lastRefreshError: null });
  });

  it('the manual refresh explains the 24-hour rule of Instagram', async () => {
    rows = [row({ tokenExpiresAt: inMs(60 * DAY) })];
    await expect(svc.refreshAccessToken('c1', 't1')).rejects.toThrow('less than 24 hours old');
  });

  it('getDecryptedAccessToken gives null for a broken account', async () => {
    rows = [row({ reauthRequiredAt: new Date() })];
    await expect(svc.getDecryptedAccessToken('c1')).resolves.toBeNull();
  });

  it('a reconnect updates the newest row and makes the copies inactive', async () => {
    rows = [row({ id: 'c2', reauthRequiredAt: new Date(), lastRefreshError: 'x' }), row()];
    const saved = await svc.saveOAuthCredential('u1', 't1', 'w1', 'instagram' as any, 'Instagram', {
      accessToken: 'fresh', expiresIn: 5184000, accountId: 'ig1', accountName: 'club',
    });
    expect(saved).toMatchObject({ id: 'c2', name: 'Club', accessToken: 'enc:fresh', reauthRequiredAt: null, isActive: true });
    expect(repo.update.mock.calls[0][0].id.value).toEqual(['c1']);
    expect(repo.update.mock.calls[0][1]).toEqual({ isActive: false });
  });

  it('testConnection asks the platform', async () => {
    rows = [row({ tokenExpiresAt: inMs(30 * DAY) })];
    await expect(svc.testConnection('c1', 't1')).resolves.toBe(true);
    expect(oauth.getAccountInfo).toHaveBeenCalledWith('instagram', 'old');
    oauth.getAccountInfo.mockRejectedValue({ response: { status: 401 } });
    await expect(svc.testConnection('c1', 't1')).resolves.toBe(false);
  });
});
