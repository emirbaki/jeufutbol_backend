import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { firstValueFrom } from 'rxjs';
import { PlatformName } from '../entities/credential.entity';
import { describeProviderError } from './token-refresh.error';

interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  authUrl: string;
  tokenUrl: string;
  redirectUri: string;
  scope: string[];
}

@Injectable()
export class OAuthService {
  private readonly logger = new Logger(OAuthService.name);
  private configs: Map<PlatformName, OAuthConfig>;

  constructor(
    private httpService: HttpService,
    private configService: ConfigService,
  ) {
    this.initializeConfigs();
  }

  private initializeConfigs() {
    const baseUrl = this.configService.get('API_URL');
    if (!baseUrl) throw new Error('API_URL environment variable is not set');

    const twitterClientId = this.configService.get('X_CLIENT_ID');
    const twitterClientSecret = this.configService.get('X_CLIENT_SECRET');
    const facebookClientId = this.configService.get('FACEBOOK_APP_ID');
    const facebookClientSecret = this.configService.get('FACEBOOK_APP_SECRET');
    const instagramClientId = this.configService.get('INSTAGRAM_APP_ID');
    const instagramClientSecret = this.configService.get(
      'INSTAGRAM_APP_SECRET',
    );
    const tiktokClientId = this.configService.get('TIKTOK_CLIENT_KEY');
    const tiktokClientSecret = this.configService.get('TIKTOK_CLIENT_SECRET');

    if (
      !twitterClientId ||
      !twitterClientSecret ||
      !facebookClientId ||
      !facebookClientSecret ||
      !instagramClientId ||
      !instagramClientSecret ||
      !tiktokClientId ||
      !tiktokClientSecret
    ) {
      throw new Error(
        'OAuth credentials not properly configured in environment variables',
      );
    }

    this.configs = new Map([
      [
        PlatformName.X,
        {
          clientId: this.configService.get('X_CLIENT_ID')!,
          clientSecret: this.configService.get('X_CLIENT_SECRET')!,
          authUrl: 'https://x.com/i/oauth2/authorize',
          tokenUrl: 'https://api.x.com/2/oauth2/token',
          redirectUri: `${baseUrl}/api/credentials/oauth/callback`,
          scope: [
            'tweet.read',
            'tweet.write',
            'users.read',
            'offline.access',
            'media.write',
          ],
        },
      ],
      [
        PlatformName.FACEBOOK,
        {
          clientId: this.configService.get('FACEBOOK_APP_ID')!,
          clientSecret: this.configService.get('FACEBOOK_APP_SECRET')!,
          authUrl: 'https://www.facebook.com/v18.0/dialog/oauth',
          tokenUrl: 'https://graph.facebook.com/v18.0/oauth/access_token',
          redirectUri: `${baseUrl}/api/credentials/oauth/callback`,
          scope: [
            'pages_manage_posts',
            'pages_read_engagement',
            'instagram_basic',
            'instagram_content_publish',
          ],
        },
      ],
      [
        PlatformName.INSTAGRAM,
        {
          clientId: this.configService.get('INSTAGRAM_APP_ID')!,
          clientSecret: this.configService.get('INSTAGRAM_APP_SECRET')!,
          authUrl: 'https://www.instagram.com/oauth/authorize',
          tokenUrl: 'https://api.instagram.com/oauth/access_token',
          redirectUri: `${baseUrl}/api/credentials/oauth/callback`,
          scope: [
            'instagram_business_basic',
            'instagram_business_content_publish',
            'instagram_business_manage_insights',
          ],
        },
      ],
      [
        PlatformName.TIKTOK,
        {
          clientId: this.configService.get('TIKTOK_CLIENT_KEY')!,
          clientSecret: this.configService.get('TIKTOK_CLIENT_SECRET')!,
          authUrl: 'https://www.tiktok.com/v2/auth/authorize/',
          tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/',
          redirectUri: `${baseUrl}/api/credentials/oauth/callback`,
          scope: [
            'user.info.basic',
            'video.upload',
            'user.info.profile',
            'user.info.stats',
            'video.list',
            'video.publish',
          ],
        },
      ],
      [
        PlatformName.YOUTUBE,
        {
          clientId: this.configService.get('YOUTUBE_CLIENT_ID') || '',
          clientSecret: this.configService.get('YOUTUBE_CLIENT_SECRET') || '',
          authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
          tokenUrl: 'https://oauth2.googleapis.com/token',
          redirectUri: `${baseUrl}/api/credentials/oauth/callback`,
          scope: [
            'https://www.googleapis.com/auth/youtube.upload',
            'https://www.googleapis.com/auth/youtube.readonly',
            'https://www.googleapis.com/auth/yt-analytics.readonly',
            'https://www.googleapis.com/auth/youtube',
            'https://www.googleapis.com/auth/yt-analytics-monetary.readonly'
          ],
        },
      ],
    ]);
  }

  /**
   * Get OAuth authorization URL. X needs a PKCE verifier.
   */
  getAuthorizationUrl(platform: PlatformName, state: string, codeVerifier?: string): string {
    const config = this.configs.get(platform);
    if (!config) {
      throw new Error(`OAuth not configured for ${platform}`);
    }

    let params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: 'code',
      scope: config.scope.join(','),
      state,
    });

    // if (platform === PlatformName.INSTAGRAM) {
    //   params = new URLSearchParams({
    //     client_id: config.clientId,
    //     redirect_uri: config.redirectUri,
    //     response_type: 'code',
    //     scope: config.scope.join(','),
    //     state,
    //   });
    //   params.append('display', 'popup');
    //   params.append('extras', JSON.stringify({"setup":{"channel":"IG_API_ONBOARDING"}}));
    // }

    // Platform-specific additions
    if (platform === PlatformName.X) {
      if (!codeVerifier) throw new Error('X needs a PKCE code verifier');
      params.append('code_challenge', createHash('sha256').update(codeVerifier).digest('base64url'));
      params.append('code_challenge_method', 'S256');
      params.set('scope', config.scope.join(' '));
    } else if (platform === PlatformName.TIKTOK) {
      params = new URLSearchParams({
        client_key: config.clientId,
        redirect_uri: config.redirectUri,
        response_type: 'code',
        scope: config.scope.join(','),
        state,
      });
    } else if (platform === PlatformName.YOUTUBE) {
      // Google OAuth2 requires space-separated scopes and access_type for refresh token
      params = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        response_type: 'code',
        scope: config.scope.join(' '),
        state,
        access_type: 'offline', // Required for refresh token
        prompt: 'consent', // Force consent to get refresh token
      });
    }
    return `${config.authUrl}?${params.toString()}`;
  }

  /**
   * Exchange authorization code for access token
   */
  async exchangeCodeForToken(
    platform: PlatformName,
    code: string,
    codeVerifier?: string,
  ): Promise<{
    accessToken: string;
    accessSecret?: string;
    refreshToken?: string;
    expiresIn: number;
    scope?: string[];
  }> {
    const config = this.configs.get(platform);
    if (!config) {
      throw new Error(`OAuth not configured for ${platform}`);
    }

    let params = new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: config.redirectUri,
    });

    if (platform === PlatformName.X) {
      if (!codeVerifier) throw new Error('X needs a PKCE code verifier');
      params.set('code_verifier', codeVerifier);
    } else if (platform === PlatformName.TIKTOK) {
      params = new URLSearchParams({
        client_key: config.clientId,
        client_secret: config.clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: config.redirectUri,
      });
    }
    const credentials = Buffer.from(
      `${this.configService.get('X_CLIENT_ID')}:${this.configService.get('X_CLIENT_SECRET')}`,
    ).toString('base64');
    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${credentials}`,
    };
    const response = await firstValueFrom(
      this.httpService.post(config.tokenUrl, params.toString(), {
        headers:
          platform === PlatformName.X
            ? headers
            : {
              'Content-Type': 'application/x-www-form-urlencoded',
            },
      }),
    );

    // TikTok can answer 200 with an error in the body.
    if (!response.data?.access_token) {
      throw new Error(`${platform} did not give a token (${describeProviderError({ response })}).`);
    }

    let accessToken = response.data?.access_token;
    let refreshToken = response.data?.refresh_token;
    let expiresIn = response.data?.expires_in || 3600;
    let scope = response.data?.scope?.split(' ');

    // TikTok specific parsing
    if (platform === PlatformName.TIKTOK) {
      // TikTok scope is comma-separated
      if (typeof response.data?.scope === 'string') {
        scope = response.data.scope.split(',');
      }
    }

    // Exchange for long-lived token (Facebook)
    if (platform === PlatformName.FACEBOOK) {
      try {
        const exchangeParams = new URLSearchParams({
          grant_type: 'fb_exchange_token',
          client_id: config.clientId,
          client_secret: config.clientSecret,
          fb_exchange_token: accessToken,
        });

        const exchangeResponse = await firstValueFrom(
          this.httpService.get(
            'https://graph.facebook.com/v18.0/oauth/access_token',
            { params: exchangeParams },
          ),
        );

        if (!exchangeResponse.data?.access_token) throw { response: exchangeResponse };
        accessToken = exchangeResponse.data.access_token;
        expiresIn = exchangeResponse.data.expires_in || 5184000; // ~60 days
      } catch (error) {
        throw this.longLivedError(platform, error);
      }
    }

    // Exchange for long-lived token (Instagram)
    if (platform === PlatformName.INSTAGRAM) {
      try {
        const exchangeParams = new URLSearchParams({
          grant_type: 'ig_exchange_token',
          client_secret: config.clientSecret,
          access_token: accessToken,
        });

        const exchangeResponse = await firstValueFrom(
          this.httpService.get(
            'https://graph.instagram.com/access_token',
            { params: exchangeParams },
          ),
        );

        if (!exchangeResponse.data?.access_token) throw { response: exchangeResponse };
        accessToken = exchangeResponse.data.access_token;
        expiresIn = exchangeResponse.data.expires_in || 5184000; // ~60 days
      } catch (error) {
        throw this.longLivedError(platform, error);
      }
    }

    return {
      accessToken,
      accessSecret: response.data.access_secret,
      refreshToken,
      expiresIn,
      scope,
    };
  }

  /**
   * Without the long-lived token the account stops within hours, so the connection must fail.
   */
  private longLivedError(platform: PlatformName, error: any): Error {
    const reason = describeProviderError(error);
    this.logger.error(`The long-lived ${platform} token exchange failed: ${reason}`);
    return new Error(`${platform} did not give a long-lived token (${reason}). Try to connect again.`);
  }

  /**
   * Get account information
   */
  async getAccountInfo(
    platform: PlatformName,
    accessToken: string,
  ): Promise<{
    id: string;
    name: string;
    image?: string;
  }> {
    switch (platform) {
      case PlatformName.X:
        return this.getTwitterAccountInfo(accessToken);
      case PlatformName.FACEBOOK:
        return this.getFacebookAccountInfo(accessToken);
      case PlatformName.INSTAGRAM:
        return this.getInstagramAccountInfo(accessToken);
      case PlatformName.TIKTOK:
        return this.getTiktokAccountInfo(accessToken);
      case PlatformName.YOUTUBE:
        return this.getYoutubeAccountInfo(accessToken);
      default:
        throw new Error(`Account info not implemented for ${platform}`);
    }
  }

  private async getTwitterAccountInfo(accessToken: string) {
    const response = await firstValueFrom(
      this.httpService.get('https://api.x.com/2/users/me', {
        headers: { Authorization: `Bearer ${accessToken}` },
        params: { 'user.fields': 'profile_image_url' },
      }),
    );

    return {
      id: response.data.data.id,
      name: response.data.data.username,
      image: response.data.data.profile_image_url,
    };
  }

  private async getFacebookAccountInfo(accessToken: string) {
    const response = await firstValueFrom(
      this.httpService.get('https://graph.facebook.com/me', {
        params: {
          access_token: accessToken,
          fields: 'id,name,picture',
        },
      }),
    );

    return {
      id: response.data.id,
      name: response.data.name,
      image: response.data.picture?.data?.url,
    };
  }

  private async getInstagramAccountInfo(accessToken: string) {
    const response = await firstValueFrom(
      this.httpService.get('https://graph.instagram.com/me', {
        params: {
          access_token: accessToken,
          fields: 'id,username,profile_picture_url',
        },
      }),
    );

    return {
      id: response.data.id,
      name: response.data.username,
      image: response.data.profile_picture_url,
    };
  }

  private async getTiktokAccountInfo(accessToken: string) {
    const response = await firstValueFrom(
      this.httpService.get('https://open.tiktokapis.com/v2/user/info/', {
        params: {
          fields: 'open_id,username,avatar_url',
        },
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }),
    );

    return {
      id: response.data.data.user.open_id,
      name: response.data.data.user.username,
      image: response.data.data.user.avatar_url,
    };
  }

  private async getYoutubeAccountInfo(accessToken: string) {
    const response = await firstValueFrom(
      this.httpService.get('https://www.googleapis.com/youtube/v3/channels', {
        params: {
          part: 'snippet',
          mine: true,
        },
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }),
    );

    const channel = response.data.items?.[0];
    if (!channel) {
      throw new Error('No YouTube channel found for this account');
    }

    return {
      id: channel.id,
      name: channel.snippet.title,
      image: channel.snippet.thumbnails?.default?.url,
    };
  }
}
