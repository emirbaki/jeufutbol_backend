import { Resolver, Query, Mutation, Args, Int } from '@nestjs/graphql';
import { ForbiddenException, UseGuards, UseInterceptors, Inject } from '@nestjs/common';
import {
  CacheInterceptor,
  CacheTTL,
  CACHE_MANAGER,
} from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { GraphqlCacheInterceptor, graphqlCacheKey } from '../cache/graphql-cache.interceptor';
import { ActiveWorkspace } from '../workspaces/active-workspace.decorator';
import { Workspace } from '../entities/workspace.entity';
import { WorkspaceAccessService } from '../workspaces/workspace-access.service';
import { AIInsightsService } from './ai-insights.service';
import { MonitoringService } from '../monitoring/monitoring.service';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { User } from '../entities/user.entity';
import { Insight } from 'src/entities/insight.entity';
import { Tweet } from '../entities/tweet.entity';
import GraphQLJSON from 'graphql-type-json';
import { JobIdResponse, BatchIndexResponse } from './types/job-response.types';
import { CombinedAuthGuard } from '../auth/guards/combined-auth.guard';
import { ApiKeyScopeGuard } from '../auth/guards/api-key-scope.guard';
import { RequireScopes } from '../auth/decorators/require-scopes.decorator';
import { ApiKeyScope } from '../auth/api-key-scopes.enum';
import { CurrentApiKey } from '../auth/decorators/current-api-key.decorator';
import { ApiKey } from '../entities/api-key.entity';

@Resolver()
@UseGuards(CombinedAuthGuard, ApiKeyScopeGuard)
@UseInterceptors(GraphqlCacheInterceptor)
export class AIInsightsResolver {
  constructor(
    private aiInsightsService: AIInsightsService,
    private monitoringService: MonitoringService,
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
    private accessService: WorkspaceAccessService,
  ) { }

  @Mutation(() => JobIdResponse, {
    description:
      'Generate AI insights (returns job ID - query jobStatus to check progress)',
  })
  @RequireScopes(ApiKeyScope.INSIGHTS_GENERATE)
  async generateAIInsights(
    @CurrentUser() user: User,
    @CurrentApiKey() apiKey: ApiKey,
    @Args('topic', { nullable: true }) topic?: string,
    @Args('llmProvider', { nullable: true }) llmProvider?: string,
    @Args('credentialId', { nullable: true, type: () => Int }) credentialId?: number,
    @ActiveWorkspace() workspace?: Workspace,
  ): Promise<JobIdResponse> {
    const tenantId = user?.tenantId || apiKey?.tenantId;
    const userId = user?.id || apiKey?.createdByUserId;

    if (!userId) throw new Error('User context required');

    return this.aiInsightsService.generateInsights({
      userId: userId,
      tenantId: tenantId,
      workspaceId: workspace!.id,
      topic,
      llmProvider: llmProvider as any,
      credentialId,
      useVectorSearch: !!topic,
    });
  }

  @Mutation(() => JobIdResponse, {
    description:
      'Generate post template (returns job ID - query jobStatus to check progress)',
  })
  @RequireScopes(ApiKeyScope.INSIGHTS_GENERATE)
  async generatePostTemplate(
    @CurrentUser() user: User,
    @CurrentApiKey() apiKey: ApiKey,
    @Args('insights', { type: () => [String] }) insights: string[],
    @Args('platform') platform: string,
    @Args('tone', { nullable: true }) tone?: string,
    @Args('llmProvider', { nullable: true }) llmProvider?: string,
    @Args('credentialId', { nullable: true, type: () => Int }) credentialId?: number,
  ): Promise<JobIdResponse> {
    const userId = user?.id || apiKey?.createdByUserId;
    if (!userId) throw new Error('User context required');

    return this.aiInsightsService.generatePostTemplate({
      insights,
      platform: platform as any,
      tone: tone as any,
      includeHashtags: true,
      includeEmojis: true,
      userId: userId,
      tenantId: user?.tenantId || apiKey?.tenantId,
      llmProvider: llmProvider as any,
      credentialId,
    });
  }

  @Query(() => GraphQLJSON)
  @RequireScopes(ApiKeyScope.INSIGHTS_READ)
  async analyzeTrends(
    @Args('topic', { nullable: true }) topic?: string,
    @Args('timeRange', { nullable: true }) timeRange?: string,
    @ActiveWorkspace() workspace?: Workspace,
  ) {
    return this.aiInsightsService.analyzeTrends({
      topic,
      timeRange: (timeRange as any) || '7d',
      minEngagement: 100,
      tenantId: workspace!.tenantId,
      workspaceId: workspace!.id,
    });
  }

  @Query(() => [Tweet])
  @RequireScopes(ApiKeyScope.INSIGHTS_READ)
  async searchTweets(
    @Args('query') query: string,
    @Args('limit', { nullable: true, type: () => Int }) limit?: number,
    @Args('offset', { nullable: true, type: () => Int }) offset?: number,
    @ActiveWorkspace() workspace?: Workspace,
  ) {
    return this.aiInsightsService.searchTweets(query, workspace!, limit || 10, offset || 0);
  }

  @Mutation(() => JobIdResponse, {
    description:
      'Index tweets to vector database (returns job ID - query jobStatus to check progress)',
  })
  @RequireScopes(ApiKeyScope.INSIGHTS_GENERATE)
  async indexTweetsToVector(
    @CurrentUser() user: User,
    @CurrentApiKey() apiKey: ApiKey,
    @Args('profileId') profileId: string,
  ): Promise<JobIdResponse> {
    const tenantId = user?.tenantId || apiKey?.tenantId;
    const userId = user?.id || apiKey?.createdByUserId;
    if (!userId) throw new Error('User context required');

    // Verify user owns this profile before allowing indexing
    const profile = await this.monitoringService.getProfile(profileId, userId, tenantId);
    this.accessService.assertRow(await this.accessService.accessFor(user, apiKey), profile.workspaceId, 'Monitored profile');

    return this.aiInsightsService.queueIndexTweets(profileId);
  }

  @Mutation(() => BatchIndexResponse, {
    description:
      'Index tweets for ALL monitored profiles (returns array of job IDs)',
  })
  @RequireScopes(ApiKeyScope.INSIGHTS_GENERATE)
  async indexAllTweetsToVector(
    @CurrentUser() user: User,
    @CurrentApiKey() apiKey: ApiKey,
    @ActiveWorkspace() workspace?: Workspace,
  ): Promise<BatchIndexResponse> {
    const tenantId = user?.tenantId || apiKey?.tenantId;
    // Queue indexing for all profiles of the active workspace
    return this.aiInsightsService.queueIndexAllTweets(tenantId, workspace!.id);
  }

  @CacheTTL(259200000) // 3 days
  @Query(() => [Insight])
  @RequireScopes(ApiKeyScope.INSIGHTS_READ)
  async getInsights(
    @CurrentUser() user: User,
    @CurrentApiKey() apiKey: ApiKey,
    @Args('limit', { nullable: true }) limit?: number,
    @ActiveWorkspace() workspace?: Workspace,
  ) {
    const tenantId = user?.tenantId || apiKey?.tenantId;
    const userId = user?.id || apiKey?.createdByUserId;
    if (!userId) throw new Error('User context required');

    return this.aiInsightsService.getInsightsForUser(
      userId,
      tenantId,
      limit,
      workspace!.id,
    );
  }

  @Mutation(() => Insight)
  @RequireScopes(ApiKeyScope.INSIGHTS_READ)
  async markInsightAsRead(
    @CurrentUser() user: User,
    @CurrentApiKey() apiKey: ApiKey,
    @Args('insightId') insightId: string,
  ) {
    const tenantId = user?.tenantId || apiKey?.tenantId;
    if (!tenantId) throw new Error('Tenant context required');

    const result = await this.aiInsightsService.markInsightAsRead(
      insightId,
      tenantId,
      await this.accessService.accessFor(user, apiKey),
    );

    // Invalidate getInsights cache for the workspace of the insight
    if (result.workspaceId) {
      await this.cacheManager.del(graphqlCacheKey(tenantId, result.workspaceId, 'getInsights'));
    }

    return result;
  }

  @Mutation(() => Boolean, {
    description: 'Queue all tweets of the organization for a new index. Only for an admin.',
  })
  @RequireScopes(ApiKeyScope.INSIGHTS_GENERATE)
  async reindexAllTweets(
    @CurrentUser() user: User,
    @CurrentApiKey() apiKey: ApiKey,
  ): Promise<boolean> {
    if ((await this.accessService.accessFor(user, apiKey)) !== 'all') {
      throw new ForbiddenException('Only an admin, or an API key for all branches, can index all tweets again.');
    }
    await this.aiInsightsService.reindexTenantTweets(user?.tenantId || apiKey?.tenantId);
    return true;
  }
}
