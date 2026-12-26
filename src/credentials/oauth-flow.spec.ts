jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));
jest.mock('ioredis', () => ({
  __esModule: true,
  default: class {
    data = new Map<string, string>();
    on() {}
    async set(k: string, v: string) { this.data.set(k, v); }
    multi() {
      const out: any[] = [];
      const chain = {
        get: (k: string) => { out.push([null, this.data.get(k) ?? null]); return chain; },
        del: (k: string) => { this.data.delete(k); return chain; },
        exec: async () => out,
      };
      return chain;
    }
    disconnect() {}
  },
}));

import { createHash } from 'crypto';
import { of, throwError } from 'rxjs';
import { CredentialsController } from './credential.controller';
import { OAuthService } from './oauth.service';
import { OAuthStateService } from './oauth-state.service';
import { isAllowedOrigin } from '../utils/allowed-origins';

const config = { get: (key: string, fallback?: any) => (key.startsWith('REDIS') ? fallback : key === 'API_URL' ? 'https://api.test' : key) } as any;

describe('OAuth connect flow', () => {
  let http: { get: jest.Mock; post: jest.Mock };
  let credentials: { saveOAuthCredential: jest.Mock };
  let controller: CredentialsController;
  const req = (origin?: string) => ({ get: (h: string) => (h === 'origin' ? origin : undefined) }) as any;
  const user = { id: 'u1', tenantId: 't1' } as any;

  const start = (platform: string, origin = 'https://jeufutbol.com.tr') =>
    controller.getOAuthUrl(req(origin), platform as any, 'Main', undefined, user);
  const finish = async (code: any, state: any, error?: string) => {
    const res = { redirect: jest.fn() };
    await controller.handleOAuthCallback(code, state, error, res as any);
    return new URL(res.redirect.mock.calls[0][0]);
  };

  beforeEach(() => {
    process.env.FRONTEND_URL = 'https://home.test';
    http = { get: jest.fn(), post: jest.fn() };
    credentials = { saveOAuthCredential: jest.fn() };
    controller = new CredentialsController(
      credentials as any,
      new OAuthService(http as any, config),
      new OAuthStateService(config),
      { resolve: jest.fn().mockResolvedValue({ id: 'w1' }) } as any,
      { accessFor: jest.fn() } as any,
    );
  });

  it('connects X with a matching S256 challenge, and the state works once', async () => {
    const { authUrl, state } = await start('x');
    const params = new URL(authUrl).searchParams;
    expect(params.get('code_challenge_method')).toBe('S256');
    http.post.mockReturnValue(of({ data: { access_token: 'a', refresh_token: 'r', expires_in: 7200 } }));
    http.get.mockReturnValue(of({ data: { data: { id: '1', username: 'club' } } }));

    const url = await finish('code', state);
    expect(url.origin).toBe('https://jeufutbol.com.tr');
    expect(url.searchParams.get('status')).toBe('success');
    const verifier = new URLSearchParams(http.post.mock.calls[0][1]).get('code_verifier')!;
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(params.get('code_challenge'));
    expect(credentials.saveOAuthCredential.mock.calls[0].slice(0, 4)).toEqual(['u1', 't1', 'w1', 'x']);

    const again = await finish('code', state);
    expect(again.searchParams.get('status')).toBe('error');
    expect(credentials.saveOAuthCredential).toHaveBeenCalledTimes(1);
  });

  it('refuses a forged state', async () => {
    const forged = Buffer.from(JSON.stringify({ userId: 'u9', tenantId: 't9', platform: 'x', frontendUrl: 'https://evil.test' })).toString('base64');
    const url = await finish('code', forged);
    expect(url.origin).toBe('https://home.test');
    expect(url.searchParams.get('status')).toBe('error');
    expect(http.post).not.toHaveBeenCalled();
  });

  it('uses FRONTEND_URL for a foreign origin, and explains a cancelled login', async () => {
    const { state } = await start('instagram', 'https://evil.test');
    const url = await finish(undefined, state, 'access_denied');
    expect(url.origin).toBe('https://home.test');
    expect(url.searchParams.get('error')).toContain('cancelled');
  });

  it('saves nothing when the long-lived Instagram exchange fails', async () => {
    const { state } = await start('instagram');
    http.post.mockReturnValue(of({ data: { access_token: 'short' } }));
    http.get.mockReturnValue(throwError(() => ({ response: { status: 400, data: { error: { code: 100 } } } })));
    const url = await finish('code', state);
    expect(url.searchParams.get('error')).toContain('long-lived token (HTTP 400, 100)');
    expect(credentials.saveOAuthCredential).not.toHaveBeenCalled();
  });

  it('saves nothing when TikTok answers 200 with an error', async () => {
    const { state } = await start('tiktok');
    http.post.mockReturnValue(of({ data: { error: 'invalid_grant' } }));
    const url = await finish('code', state);
    expect(url.searchParams.get('status')).toBe('error');
    expect(credentials.saveOAuthCredential).not.toHaveBeenCalled();
  });

  it('knows our own origins only', () => {
    expect(isAllowedOrigin('https://club.jeufutbol.com.tr')).toBe(true);
    expect(isAllowedOrigin('https://jeufutbol.com.tr.evil.test')).toBe(false);
    expect(isAllowedOrigin(undefined)).toBe(false);
  });
});
