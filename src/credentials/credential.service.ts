import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, IsNull, LessThan, MoreThan } from 'typeorm';
import {
  Credential,
  PlatformName,
  CredentialType,
} from '../entities/credential.entity';
import { EncryptionService } from './token-encryption.service';
import { TokenRefreshService } from './token-refresher.service';
import { Workspace } from '../entities/workspace.entity';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { Cron, CronExpression } from '@nestjs/schedule';
import { EmailService } from '../email/email.service';
import { OAuthService } from './oauth.service';
import { TokenRefreshError, describeProviderError, toRefreshError } from './token-refresh.error';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Meta gives no refresh token. A valid access token gets a new one, an expired token cannot. */
const SELF_REFRESHING = [PlatformName.INSTAGRAM, PlatformName.FACEBOOK];
const WITH_REFRESH_TOKEN = [PlatformName.X, PlatformName.TIKTOK, PlatformName.YOUTUBE];

/** The time before the expiry at which a refresh starts. */
const CRON_MARGIN = { selfRefreshing: 10 * DAY, withRefreshToken: 12 * HOUR };
/** On demand is the second chance, for example after a long stop of the server. */
const ON_DEMAND_MARGIN = { selfRefreshing: DAY, withRefreshToken: 5 * MINUTE };
type Margin = typeof CRON_MARGIN;

const isSelfRefreshing = (c: Credential) => SELF_REFRESHING.includes(c.platform);
const isExpired = (c: Credential) => !!c.tokenExpiresAt && c.tokenExpiresAt.getTime() <= Date.now();

@Injectable()
export class CredentialsService {
  private readonly logger = new Logger(CredentialsService.name);

  constructor(
    @InjectRepository(Credential)
    private credentialRepository: Repository<Credential>,
    private encryptionService: EncryptionService,
    private tokenRefreshService: TokenRefreshService,
    private workspacesService: WorkspacesService,
    private emailService: EmailService,
    private oauthService: OAuthService,
  ) { }

  /**
   * Save OAuth2 credentials. A new connection of the same account in the same
   * workspace updates its newest row, and makes older copies inactive.
   */
  async saveOAuthCredential(
    userId: string,
    tenantId: string,
    workspaceId: string,
    platform: PlatformName,
    name: string,
    oauthData: {
      accessToken: string;
      refreshToken?: string;
      expiresIn?: number;
      accountId: string;
      accountName: string;
      accountImage?: string;
      scope?: string[];
    },
  ): Promise<Credential> {
    const [current, ...copies] = await this.credentialRepository.find({
      where: { tenantId, workspaceId, platform, accountId: oauthData.accountId },
      order: { createdAt: 'DESC' },
    });
    const credential = current ?? new Credential();
    credential.userId = userId;
    credential.tenantId = tenantId;
    credential.workspaceId = workspaceId;
    credential.platform = platform;
    credential.type = CredentialType.OAUTH2;
    credential.name = current?.name ?? name;
    credential.isActive = true;
    credential.reauthRequiredAt = null;
    credential.lastRefreshError = null;
    credential.accessToken = this.encryptionService.encrypt(
      oauthData.accessToken,
    );
    credential.refreshToken = oauthData.refreshToken
      ? this.encryptionService.encrypt(oauthData.refreshToken)
      : null;
    credential.tokenExpiresAt = oauthData.expiresIn
      ? new Date(Date.now() + oauthData.expiresIn * 1000)
      : null;
    credential.accountId = oauthData.accountId;
    credential.accountName = oauthData.accountName;
    credential.accountImage = oauthData.accountImage!;
    credential.metadata = {
      scope: oauthData.scope || [],
      grantedAt: new Date(),
    };
    credential.encryptedData = this.encryptionService.encrypt(
      JSON.stringify(oauthData),
    );

    const saved = await this.credentialRepository.save(credential);
    if (copies.length > 0) {
      await this.credentialRepository.update({ id: In(copies.map((c) => c.id)) }, { isActive: false });
    }
    return saved;
  }

  /**
   * Get credential by ID. An account belongs to the tenant, not to one user.
   */
  async getCredential(
    credentialId: string,
    tenantId: string,
  ): Promise<Credential | null> {
    return this.credentialRepository.findOne({
      where: { id: credentialId, tenantId },
    });
  }

  /**
   * Get decrypted access token. Refreshes it first when it is about to expire.
   */
  async getAccessToken(
    credentialId: string,
    tenantId: string,
  ): Promise<string> {
    const credential = await this.getCredential(credentialId, tenantId);
    if (!credential) {
      throw new Error('Credential not found');
    }
    return this.freshAccessToken(credential);
  }

  /**
   * Refresh the token now, also when it is not about to expire.
   */
  public async refreshAccessToken(
    credentialId: string,
    tenantId: string,
  ): Promise<void> {
    const credential = await this.getCredential(credentialId, tenantId);
    if (!credential) {
      throw new Error('Credential not found');
    }
    // Instagram refuses a token that is less than 24 hours old. A new token has 60 days.
    if (
      credential.platform === PlatformName.INSTAGRAM &&
      (credential.tokenExpiresAt?.getTime() ?? 0) > Date.now() + 59 * DAY
    ) {
      throw new Error('This Instagram token is less than 24 hours old. It does not need a refresh yet.');
    }
    const { error } = await this.refreshLocked(credential.id, null);
    if (error) throw error;
  }

  private async freshAccessToken(credential: Credential): Promise<string> {
    let current = credential;
    if (!current.reauthRequiredAt && this.isDue(current, ON_DEMAND_MARGIN)) {
      const { credential: refreshed, error } = await this.refreshLocked(current.id, ON_DEMAND_MARGIN);
      if (!refreshed) throw new Error('Credential not found');
      current = refreshed;
      // After a temporary error the current token is good until it expires.
      if (error && !error.permanent && isExpired(current)) throw error;
    }
    if (current.reauthRequiredAt || !current.accessToken) {
      throw new Error(`Reconnect the ${current.platform} account "${current.accountName}". Its access is no longer valid.`);
    }
    return this.encryptionService.decrypt(current.accessToken);
  }

  private isDue(credential: Credential, margin: Margin): boolean {
    if (!credential.tokenExpiresAt) return false;
    const ms = isSelfRefreshing(credential) ? margin.selfRefreshing : margin.withRefreshToken;
    return credential.tokenExpiresAt.getTime() < Date.now() + ms;
  }

  /**
   * The only place that refreshes a token. It locks the row and reads it again,
   * so two refreshes at the same time make one request. X accepts a refresh
   * token once, so a second request would break the account.
   * With margin null it refreshes in all cases.
   */
  private async refreshLocked(
    credentialId: string,
    margin: Margin | null,
  ): Promise<{ credential: Credential | null; error?: TokenRefreshError }> {
    const result = await this.credentialRepository.manager.transaction(async (manager) => {
      const repository = manager.getRepository(Credential);
      const credential = await repository.findOne({
        where: { id: credentialId, isActive: true },
        lock: { mode: 'pessimistic_write' },
      });
      if (!credential) return { credential: null, needsPerson: false };
      if (margin && (credential.reauthRequiredAt || !this.isDue(credential, margin))) {
        return { credential, needsPerson: false };
      }

      let error: TokenRefreshError | undefined;
      try {
        await this.applyNewToken(credential);
        this.logger.log(`Refreshed credential ${credential.id} (${credential.platform})`);
      } catch (e) {
        error = toRefreshError(credential.platform, e);
        credential.lastRefreshError = error.message;
      }

      let needsPerson = false;
      if (error?.permanent && !credential.reauthRequiredAt) {
        if (await this.hasNewerCopy(repository, credential)) {
          // The person connected the account again before copies were merged.
          credential.isActive = false;
        } else {
          credential.reauthRequiredAt = new Date();
          needsPerson = true;
        }
      }
      await repository.save(credential);
      return { credential, error, needsPerson };
    });

    if (result.error) {
      this.logger.warn(`Credential ${credentialId}: ${result.error.message}`);
    }
    if (result.credential && result.needsPerson) {
      await this.notifyReconnect(result.credential.id);
    }
    return result;
  }

  private async applyNewToken(credential: Credential): Promise<void> {
    if (isSelfRefreshing(credential)) {
      if (isExpired(credential)) {
        throw new TokenRefreshError(`The ${credential.platform} token expired.`, true);
      }
    } else if (!credential.refreshToken) {
      throw new TokenRefreshError(
        `The ${credential.platform} account has no refresh token.`,
        isExpired(credential),
      );
    }

    const token = await this.tokenRefreshService.refresh(credential);
    credential.accessToken = this.encryptionService.encrypt(token.accessToken);
    if (token.refreshToken) {
      credential.refreshToken = this.encryptionService.encrypt(token.refreshToken);
    }
    credential.tokenExpiresAt = new Date(Date.now() + token.expiresIn * 1000);
    credential.reauthRequiredAt = null;
    credential.lastRefreshError = null;
  }

  private async hasNewerCopy(repository: Repository<Credential>, credential: Credential): Promise<boolean> {
    if (!credential.accountId) return false;
    const copy = await repository.findOne({
      where: {
        tenantId: credential.tenantId,
        workspaceId: credential.workspaceId ?? IsNull(),
        platform: credential.platform,
        accountId: credential.accountId,
        isActive: true,
        createdAt: MoreThan(credential.createdAt),
      },
    });
    return !!copy;
  }

  /** An email failure must not stop a refresh or a publish. The page shows the state too. */
  private async notifyReconnect(credentialId: string): Promise<void> {
    try {
      const credential = await this.credentialRepository.findOne({
        where: { id: credentialId },
        relations: { user: true },
      });
      if (!credential?.user?.email) return;
      await this.emailService.sendReconnectEmail(
        credential.user.email,
        credential.platform,
        credential.accountName ?? credential.name,
      );
    } catch (error: any) {
      this.logger.error(`The reconnect email for credential ${credentialId} failed: ${error.message}`);
    }
  }

  /**
   * Get the active accounts of the tenant, newest first.
   * Filter by workspace and by platform when given.
   */
  async listCredentials(
    tenantId: string,
    filter: { workspaceId?: string; platform?: PlatformName } = {},
  ): Promise<Credential[]> {
    const where: any = { tenantId, isActive: true };
    if (filter.workspaceId) {
      where.workspaceId = filter.workspaceId;
    }
    if (filter.platform) {
      where.platform = filter.platform;
    }

    return this.credentialRepository.find({
      where,
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * The account that a post in this workspace uses for the platform: the newest active one.
   * Throws a plain Error, because publishPost collects it as the failure reason of the platform.
   */
  async pickPublishCredential(
    tenantId: string,
    workspace: Workspace,
    platform: PlatformName,
  ): Promise<Credential> {
    const [credential] = await this.listCredentials(tenantId, {
      workspaceId: workspace.id,
      platform,
    });
    if (!credential) {
      throw new Error(
        `No ${platform} account is connected in workspace "${workspace.slug}".`,
      );
    }
    return credential;
  }

  /**
   * Move an account to another workspace of the same tenant.
   */
  async moveCredential(
    credential: Credential,
    workspaceRef: string,
  ): Promise<Credential> {
    const workspace = await this.workspacesService.resolve(
      credential.tenantId,
      workspaceRef,
    );
    credential.workspaceId = workspace.id;
    return this.credentialRepository.save(credential);
  }

  /**
   * Get credentials for a tenant by platform (for tenant-scoped operations like analytics)
   */
  async getTenantCredentials(
    tenantId: string,
    platform: PlatformName,
  ): Promise<Credential[]> {
    return this.credentialRepository.find({
      where: { tenantId, platform, isActive: true },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Get decrypted access token by credential ID (tenant-scoped - no userId check).
   * Gives null when the account has no token that works.
   */
  async getDecryptedAccessToken(credentialId: string): Promise<string | null> {
    const credential = await this.credentialRepository.findOne({
      where: { id: credentialId, isActive: true },
    });
    if (!credential?.accessToken) return null;
    try {
      return await this.freshAccessToken(credential);
    } catch (error: any) {
      this.logger.warn(`No access token for credential ${credentialId}: ${error.message}`);
      return null;
    }
  }

  /**
   * Delete credential
   */
  async deleteCredential(
    credentialId: string,
    tenantId: string,
  ): Promise<void> {
    await this.credentialRepository.delete({
      id: credentialId,
      tenantId,
    });
  }

  /**
   * Refreshes Instagram and Facebook tokens from 10 days before the expiry, and
   * the other platforms from 12 hours before. A failed refresh runs again in the
   * next cron, except when the account needs a new connection.
   */
  @Cron(CronExpression.EVERY_12_HOURS)
  async refreshExpiringTokens(): Promise<void> {
    const due = (platforms: PlatformName[], ms: number) => ({
      isActive: true,
      reauthRequiredAt: IsNull(),
      platform: In(platforms),
      tokenExpiresAt: LessThan(new Date(Date.now() + ms)),
    });

    let credentials: Credential[];
    try {
      credentials = await this.credentialRepository.find({
        where: [
          due(SELF_REFRESHING, CRON_MARGIN.selfRefreshing),
          due(WITH_REFRESH_TOKEN, CRON_MARGIN.withRefreshToken),
        ],
      });
    } catch (error: any) {
      this.logger.error(`[Cron] Query error: ${error.message}`);
      return;
    }

    for (const { id } of credentials) {
      try {
        await this.refreshLocked(id, CRON_MARGIN);
      } catch (error: any) {
        this.logger.error(`[Cron] Refresh failed for ${id}: ${error.message}`);
      }
    }
  }

  /**
   * Test credential connection: read the account from the platform.
   */
  async testConnection(
    credentialId: string,
    tenantId: string,
  ): Promise<boolean> {
    const credential = await this.getCredential(credentialId, tenantId);
    if (!credential) return false;
    try {
      const accessToken = await this.freshAccessToken(credential);
      await this.oauthService.getAccountInfo(credential.platform, accessToken);
      return true;
    } catch (error: any) {
      const reason = error.response ? describeProviderError(error) : error.message;
      this.logger.warn(`Connection test failed for credential ${credentialId}: ${reason}`);
      return false;
    }
  }
}
