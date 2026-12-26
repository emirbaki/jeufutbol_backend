jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

import { of, throwError } from 'rxjs';
import { TokenRefreshService } from './token-refresher.service';

describe('TokenRefreshService', () => {
  const http = { get: jest.fn(), post: jest.fn() };
  const enc = { decrypt: (v: string) => v.replace('enc:', '') };
  const svc = new TokenRefreshService(http as any, { get: (k: string) => k } as any, enc as any);
  const credential = (platform: string) => ({ platform, accessToken: 'enc:SECRET', refreshToken: 'enc:SECRET' }) as any;
  const fail = (status: number, data: any) => throwError(() => ({ response: { status, data } }));

  beforeEach(() => jest.resetAllMocks());

  it('refreshes Instagram with the access token and a timeout', async () => {
    http.get.mockReturnValue(of({ data: { access_token: 'new', expires_in: 5183944 } }));
    await expect(svc.refresh(credential('instagram'))).resolves.toEqual({
      accessToken: 'new', refreshToken: undefined, expiresIn: 5183944,
    });
    expect(http.get).toHaveBeenCalledWith('https://graph.instagram.com/refresh_access_token', {
      params: { grant_type: 'ig_refresh_token', access_token: 'SECRET' },
      timeout: 10000,
    });
  });

  it.each([
    ['instagram', 400, { error: { code: 190, message: 'bad token SECRET' } }, true],
    ['instagram', 400, { error: { code: 4 } }, false],
    ['youtube', 400, { error: 'invalid_grant' }, true],
    ['x', 400, { error: 'invalid_request' }, true],
    ['youtube', 400, { error: 'invalid_request' }, false],
    ['x', 503, 'down', false],
  ])('%s %i %j is permanent: %s', async (platform, status, data, permanent) => {
    http.get.mockReturnValue(fail(status, data));
    http.post.mockReturnValue(fail(status, data));
    const error = await svc.refresh(credential(platform)).catch((e) => e);
    expect(error.permanent).toBe(permanent);
    expect(error.message).not.toContain('SECRET');
  });

  it('treats a TikTok error in a 200 answer as an error', async () => {
    http.post.mockReturnValue(of({ data: { error: 'invalid_grant' } }));
    await expect(svc.refresh(credential('tiktok'))).rejects.toMatchObject({ permanent: true });
  });
});
