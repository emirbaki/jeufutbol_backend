/**
 * A failed token refresh. The message holds only the HTTP status and the error
 * code of the provider, because provider texts can contain the token.
 */
export class TokenRefreshError extends Error {
  constructor(
    message: string,
    /** True when only a new login by a person can fix the account. */
    readonly permanent: boolean,
  ) {
    super(message);
    this.name = 'TokenRefreshError';
  }
}

/** Meta: the access token expired, or the user or Meta revoked it. */
const META_INVALID_TOKEN = 190;

function providerCode(body: any): string | number | undefined {
  // Meta: { error: { code: 190 } }. OAuth 2: { error: 'invalid_grant' }.
  if (body?.error && typeof body.error === 'object') return body.error.code;
  return body?.error || undefined;
}

/** A short text about a provider error that is safe for logs, the database and the user. */
export function describeProviderError(error: any): string {
  const status = error?.response?.status;
  const code = providerCode(error?.response?.data);
  if (status) return code === undefined ? `HTTP ${status}` : `HTTP ${status}, ${code}`;
  return error?.code ? String(error.code) : 'No response from the provider';
}

export function toRefreshError(platform: string, error: any): TokenRefreshError {
  if (error instanceof TokenRefreshError) return error;
  const code = providerCode(error?.response?.data);
  const permanent =
    code === META_INVALID_TOKEN ||
    code === 'invalid_grant' ||
    // X sends invalid_request for a refresh token that is used or revoked.
    (platform === 'x' && code === 'invalid_request');
  return new TokenRefreshError(
    `The ${platform} token refresh failed (${describeProviderError(error)}).`,
    permanent,
  );
}
