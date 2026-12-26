import { Injectable } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { Credential, PlatformName } from '../entities/credential.entity';
import { EncryptionService } from './token-encryption.service';
import { toRefreshError } from './token-refresh.error';

export interface RefreshedToken {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
}

const REQUEST_TIMEOUT_MS = 10_000;
const FORM_HEADERS = { 'Content-Type': 'application/x-www-form-urlencoded' };

@Injectable()
export class TokenRefreshService {
  constructor(
    private httpService: HttpService,
    private configService: ConfigService,
    private encryptionService: EncryptionService,
  ) { }

  /**
   * Get a new token from the platform. Every failure is a TokenRefreshError.
   */
  async refresh(credential: Credential): Promise<RefreshedToken> {
    try {
      const { data, defaultExpiresIn } = await this.request(credential);
      // TikTok can answer 200 with an error in the body, or nest the token under data.
      const token = data?.data?.access_token ? data.data : data;
      if (!token?.access_token) {
        throw { response: { status: 200, data } };
      }
      return {
        accessToken: token.access_token,
        refreshToken: token.refresh_token || undefined,
        expiresIn: token.expires_in || defaultExpiresIn,
      };
    } catch (error) {
      throw toRefreshError(credential.platform, error);
    }
  }

  private async request(credential: Credential): Promise<{ data: any; defaultExpiresIn: number }> {
    switch (credential.platform) {
      case PlatformName.X: {
        const basic = Buffer.from(
          `${this.configService.get('X_CLIENT_ID')}:${this.configService.get('X_CLIENT_SECRET')}`,
        ).toString('base64');
        const data = await this.post(
          'https://api.x.com/2/oauth2/token',
          { grant_type: 'refresh_token', refresh_token: this.refreshTokenOf(credential) },
          { Authorization: `Basic ${basic}` },
        );
        return { data, defaultExpiresIn: 7200 };
      }
      case PlatformName.TIKTOK: {
        const data = await this.post('https://open.tiktokapis.com/v2/oauth/token/', {
          client_key: this.configService.get('TIKTOK_CLIENT_KEY')!,
          client_secret: this.configService.get('TIKTOK_CLIENT_SECRET')!,
          grant_type: 'refresh_token',
          refresh_token: this.refreshTokenOf(credential),
        });
        return { data, defaultExpiresIn: 86400 };
      }
      case PlatformName.YOUTUBE: {
        const data = await this.post('https://oauth2.googleapis.com/token', {
          client_id: this.configService.get('YOUTUBE_CLIENT_ID')!,
          client_secret: this.configService.get('YOUTUBE_CLIENT_SECRET')!,
          grant_type: 'refresh_token',
          refresh_token: this.refreshTokenOf(credential),
        });
        return { data, defaultExpiresIn: 3600 };
      }
      // Meta gives no refresh token: a valid access token is exchanged for a new one.
      case PlatformName.FACEBOOK: {
        const data = await this.get('https://graph.facebook.com/v18.0/oauth/access_token', {
          grant_type: 'fb_exchange_token',
          client_id: this.configService.get('FACEBOOK_APP_ID')!,
          client_secret: this.configService.get('FACEBOOK_APP_SECRET')!,
          fb_exchange_token: this.encryptionService.decrypt(credential.accessToken!),
        });
        return { data, defaultExpiresIn: 5184000 }; // 60 days
      }
      case PlatformName.INSTAGRAM: {
        const data = await this.get('https://graph.instagram.com/refresh_access_token', {
          grant_type: 'ig_refresh_token',
          access_token: this.encryptionService.decrypt(credential.accessToken!),
        });
        return { data, defaultExpiresIn: 5184000 }; // 60 days
      }
      default:
        throw new Error('Token refresh is not implemented for this platform');
    }
  }

  private refreshTokenOf(credential: Credential): string {
    return this.encryptionService.decrypt(credential.refreshToken!);
  }

  private async post(url: string, body: Record<string, string>, headers: Record<string, string> = {}) {
    const response = await firstValueFrom(
      this.httpService.post(url, new URLSearchParams(body).toString(), {
        headers: { ...FORM_HEADERS, ...headers },
        timeout: REQUEST_TIMEOUT_MS,
      }),
    );
    return response.data;
  }

  private async get(url: string, params: Record<string, string>) {
    const response = await firstValueFrom(
      this.httpService.get(url, { params, timeout: REQUEST_TIMEOUT_MS }),
    );
    return response.data;
  }
}
