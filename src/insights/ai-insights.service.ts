import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, Raw } from 'typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Tweet } from '../entities/tweet.entity';
import { TweetMonitoredProfile } from '../entities/tweet-monitored-profile.entity';
import { MonitoredProfile } from '../entities/monitored-profile.entity';
import { Insight, InsightType } from '../entities/insight.entity';
import { VectorDbService } from './vector-db.service';
import { findLatestTweets } from '../tweets/latest-tweets.query';
import { LLMService, LLMProvider, LLMTypes } from './llm.service';
import { createReactAgent } from '@langchain/langgraph/prebuilt';
import { MemorySaver } from '@langchain/langgraph';
import { HumanMessage } from '@langchain/core/messages';
import {
  PostGeneratorTool,
  TrendAnalysisTool,
  ContentSuggestionTool,
} from './tools/post-generator.tool';

import { PostsService } from '../post/post.service';
import { QUEUE_NAMES, AI_INSIGHTS_JOBS } from '../queue/queue.config';
import {
  GenerateInsightsJobData,
  GeneratePostJobData,
  IndexTweetsJobData,
} from './dto/job.dto';

export interface GenerateInsightsDto {
  workspaceId: string;
  userId: string;
  tenantId: string;
  topic?: string;
  llmProvider?: LLMProvider;
  useVectorSearch?: boolean;
  credentialId?: number;
}

export interface PostTemplateDto {
  insights: string[];
  platform: 'twitter' | 'instagram' | 'facebook' | 'tiktok';
  tone?: 'professional' | 'casual' | 'humorous' | 'informative' | 'engaging';
  includeHashtags?: boolean;
  includeEmojis?: boolean;
  userId?: string;
  tenantId: string;
  llmProvider?: LLMProvider;
  credentialId?: number;
}

import { WorkspaceAccess, reaches } from '../workspaces/workspace-access.service';

@Injectable()
export class AIInsightsService {
  private readonly logger = new Logger(AIInsightsService.name);

  constructor(
    @InjectRepository(Tweet)
    private tweetRepository: Repository<Tweet>,
    @InjectRepository(TweetMonitoredProfile)
    private tweetMonitoredProfileRepository: Repository<TweetMonitoredProfile>,
    @InjectRepository(MonitoredProfile)
    private monitoredProfileRepository: Repository<MonitoredProfile>,
    @InjectRepository(Insight)
    private insightRepository: Repository<Insight>,
    private vectorDbService: VectorDbService,
    private llmService: LLMService,
    private postsService: PostsService,
    @InjectQueue(QUEUE_NAMES.AI_INSIGHTS)
    private aiInsightsQueue: Queue,
  ) { }

  /**
   * Index tweets to vector database (Queue-based - returns job ID)
   */
  async queueIndexTweets(profileId: string): Promise<{ jobId: string }> {
    const jobData: IndexTweetsJobData = { profileId };

    const job = await this.aiInsightsQueue.add(
      AI_INSIGHTS_JOBS.INDEX_TWEETS,
      jobData,
      {
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    );

    this.logger.log(
      `Enqueued tweet indexing job ${job.id} for profile ${profileId}`,
    );

    return { jobId: job.id || '' };
  }

  /**
   * Queue tweet indexing for ALL profiles in a tenant
   */
  async queueIndexAllTweets(
    tenantId: string,
    workspaceId: string,
  ): Promise<{ jobIds: string[]; profileCount: number }> {
    // Get all active profiles of this workspace
    const profiles = await this.monitoredProfileRepository.find({
      where: { tenantId, workspaceId, isActive: true },
    });

    if (profiles.length === 0) {
      this.logger.warn(`No active profiles found for tenant ${tenantId}`);
      return { jobIds: [], profileCount: 0 };
    }

    const jobIds: string[] = [];

    // Queue a job for each profile
    for (const profile of profiles) {
      const jobData: IndexTweetsJobData = { profileId: profile.id };

      const job = await this.aiInsightsQueue.add(
        AI_INSIGHTS_JOBS.INDEX_TWEETS,
        jobData,
        {
          removeOnComplete: 100,
          removeOnFail: 500,
        },
      );

      if (job.id) {
        jobIds.push(job.id);
      }
    }

    this.logger.log(
      `Enqueued ${jobIds.length} tweet indexing jobs for tenant ${tenantId} (${profiles.length} profiles)`,
    );

    return { jobIds, profileCount: profiles.length };
  }

  /**
   * Index all new tweets of a profile (Internal - called by the processors)
   */
  async indexTweetsToVectorDb(profileId: string): Promise<number> {
    try {
      const profile = await this.monitoredProfileRepository.findOne({
        where: { id: profileId },
      });

      let total = 0;
      for (;;) {
        // Each round marks its tweets as indexed, so the next round gets other tweets.
        const tweets = await this.tweetRepository
          .createQueryBuilder('tweet')
          .innerJoin('tweet.tweetMonitoredProfiles', 'link', 'link.monitoredProfileId = :profileId', { profileId })
          .where('tweet.isIndexedInVector = false')
          .orderBy('tweet.createdAt', 'DESC')
          .limit(100)
          .getMany();
        if (tweets.length === 0) break;
        total += await this.indexTweetsBatch(tweets, profile?.xUsername || 'unknown');
      }

      this.logger.log(`Indexed ${total} new tweets of profile ${profileId}`);
      return total;
    } catch (error) {
      this.logger.error(`Failed to index tweets: ${error.message}`);
      throw error;
    }
  }

  /**
   * Helper to index a batch of tweets
   */
  private async indexTweetsBatch(tweets: Tweet[], username: string = 'unknown'): Promise<number> {
    try {
      // Process in smaller batches to avoid overwhelming ChromaDB
      const BATCH_SIZE = 50;
      const DELAY_BETWEEN_BATCHES_MS = 1000; // 1 second
      let totalIndexed = 0;

      for (let i = 0; i < tweets.length; i += BATCH_SIZE) {
        const batch = tweets.slice(i, i + BATCH_SIZE);

        const documents = batch.map((tweet) => ({
          id: tweet.id,
          content: tweet.content,
          metadata: {
            tweetId: tweet.tweetId,
            username,
            timestamp: tweet.createdAt.toISOString(),
            likes: tweet.likes,
            retweets: tweet.retweets,
            hashtags: (tweet.hashtags || []).join(', '), // Convert array to string
            mentions: (tweet.mentions || []).join(', '), // Convert array to string
          },
        }));
        await this.vectorDbService.addDocuments(documents);

        // Mark tweets as indexed
        await this.tweetRepository.update(
          batch.map((t) => t.id),
          { isIndexedInVector: true },
        );

        totalIndexed += documents.length;

        this.logger.log(
          `Indexed batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(tweets.length / BATCH_SIZE)} (${documents.length} tweets)`,
        );

        // Add delay between batches (except for last batch)
        if (i + BATCH_SIZE < tweets.length) {
          await new Promise((resolve) =>
            setTimeout(resolve, DELAY_BETWEEN_BATCHES_MS),
          );
        }
      }

      this.logger.log(
        `✓ Successfully indexed ${totalIndexed} tweets to vector DB`,
      );
      return totalIndexed;
    } catch (error) {
      this.logger.error(`Failed to batch index tweets: ${error.message}`);
      throw error;
    }
  }

  /**
   * Generate AI insights for a user (Queue-based - returns job ID)
   */
  async generateInsights(dto: GenerateInsightsDto): Promise<{ jobId: string }> {
    const jobData: GenerateInsightsJobData = dto;

    const job = await this.aiInsightsQueue.add(
      AI_INSIGHTS_JOBS.GENERATE_INSIGHTS,
      jobData,
      {
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    );

    this.logger.log(
      `Enqueued insight generation job ${job.id} for user ${dto.userId}`,
    );

    return { jobId: job.id || '' };
  }

  /**
   * Generate AI insights for a user (Internal - called by processor)
   */
  async generateInsightsInternal(dto: GenerateInsightsDto): Promise<Insight[]> {
    const { userId, topic, llmProvider, credentialId, useVectorSearch } = dto;

    try {
      this.logger.log(`Generating insights for user ${userId}`);

      // The monitored profiles of the workspace
      const profiles = await this.monitoredProfileRepository.find({
        where: { tenantId: dto.tenantId, workspaceId: dto.workspaceId, isActive: true },
      });

      if (profiles.length === 0) {
        this.logger.warn('No monitored profiles found');
        return [];
      }

      // Get recent tweets
      let relevantTweets: Tweet[];

      if (useVectorSearch && topic) {
        // Use vector search for relevant tweets
        try {
          const searchResults = await this.vectorDbService.search(topic, await this.indexedUsernames(profiles), 50);
          // The vector index holds the tweets of all tenants. Keep only the
          // tweets of the monitored profiles of this workspace.
          const foundIds = searchResults.map((r) => r.id);
          const links = foundIds.length
            ? await this.tweetMonitoredProfileRepository.find({
                where: {
                  tweetId: In(foundIds),
                  monitoredProfileId: In(profiles.map((p) => p.id)),
                },
              })
            : [];
          const tweetIds = [...new Set(links.map((l) => l.tweetId))];

          if (tweetIds.length > 0) {
            relevantTweets = await this.tweetRepository.find({
              where: { id: In(tweetIds) },
            });
            this.logger.log(
              `Found ${relevantTweets.length} tweets via vector search for topic: "${topic}"`,
            );
          } else {
            this.logger.warn(
              `No vector search results for topic: "${topic}", falling back to recent tweets`,
            );
            relevantTweets = [];
          }
        } catch (error) {
          this.logger.error(
            `Vector search failed: ${error.message}, falling back to recent tweets`,
          );
          relevantTweets = [];
        }

        // Fallback to recent tweets if vector search found nothing
        if (relevantTweets.length === 0) {
          const weekAgo = new Date();
          weekAgo.setDate(weekAgo.getDate() - 7);
          const profileIds = profiles.map((p) => p.id);
          relevantTweets = await findLatestTweets(this.tweetRepository, profileIds, { since: weekAgo, limit: 100 });
          this.logger.log(
            `Using ${relevantTweets.length} recent tweets as fallback`,
          );
        }
      } else {
        // Get recent tweets (last 7 days)
        const weekAgo = new Date();
        weekAgo.setDate(weekAgo.getDate() - 7);
        const profileIds = profiles.map((p) => p.id);
        relevantTweets = await findLatestTweets(this.tweetRepository, profileIds, { since: weekAgo, limit: 100 });
      }

      if (relevantTweets.length === 0) {
        this.logger.warn('No relevant tweets found');
        return [];
      }

      // Generate insights using LLM
      const insights = await this.analyzeWithLLM(
        relevantTweets,
        userId,
        dto.tenantId,
        topic,
        llmProvider,
        credentialId
      );

      // Save insights to database, in the workspace of the profiles
      for (const insight of insights) insight.workspaceId = dto.workspaceId;
      const savedInsights = await this.insightRepository.save(insights);

      this.logger.log(`Generated ${savedInsights.length} insights`);
      return savedInsights;
    } catch (error) {
      this.logger.error(`Failed to generate insights: ${error.message}`);
      throw error;
    }
  }

  /**
   * The usernames of these profiles as the vector index can hold them. Another
   * workspace can write the same X account with other capital letters, and a
   * shared tweet keeps the spelling of the last workspace that indexed it.
   */
  private async indexedUsernames(profiles: MonitoredProfile[]): Promise<string[]> {
    const names = [...new Set(profiles.map((p) => p.xUsername.toLowerCase()))];
    const spellings = await this.monitoredProfileRepository.find({
      where: { xUsername: Raw((column) => `LOWER(${column}) IN (:...names)`, { names }) },
      select: ['id', 'xUsername'],
    });
    return [...new Set(spellings.map((p) => p.xUsername))];
  }

  /**
   * Search the tweets of the profiles that a workspace monitors, by meaning
   */
  async searchTweets(
    query: string,
    workspace: { tenantId: string; id: string },
    limit = 10,
    offset = 0,
  ): Promise<any[]> {
    try {
      const profiles = await this.monitoredProfileRepository.find({
        where: { tenantId: workspace.tenantId, workspaceId: workspace.id, isActive: true },
      });
      if (profiles.length === 0) return [];

      this.logger.log(`Searching tweets for query: "${query}" (limit: ${limit}, offset: ${offset})`);

      const searchResults = await this.vectorDbService.search(
        query,
        await this.indexedUsernames(profiles),
        limit,
        offset,
      );
      const tweetIds = searchResults.map((r) => r.id);

      if (tweetIds.length === 0) {
        return [];
      }

      // The links decide what the workspace can see. The vector filter only finds candidates.
      // The relation loads only the links of this workspace, so no foreign profile ID goes out.
      const tweets = await this.tweetRepository.find({
        where: {
          id: In(tweetIds),
          tweetMonitoredProfiles: { monitoredProfileId: In(profiles.map((p) => p.id)) },
        },
        relations: ['tweetMonitoredProfiles'],
      });

      // Create a map for O(1) lookup
      const tweetMap = new Map(tweets.map(t => [t.id, t]));

      // Map IDs back to tweets, preserving relevance order
      // Also attach the first monitoredProfileId for frontend matching
      return tweetIds
        .map(id => tweetMap.get(id))
        .filter(t => !!t)
        .map(t => ({
          ...t,
          monitoredProfileId: t.tweetMonitoredProfiles?.[0]?.monitoredProfileId,
        }));

    } catch (error) {
      this.logger.error(`Tweet search failed: ${error.message}`);
      throw error;
    }
  }

  /**
   * Analyze tweets using LLM
   */
  private async analyzeWithLLM(
    tweets: Tweet[],
    userId: string,
    tenantId: string,
    topic?: string,
    llmProvider?: LLMProvider,
    credentialId?: number,
  ): Promise<Insight[]> {
    const tweetsSummary = tweets.slice(0, 30).map((t, idx) => ({
      index: idx + 1,
      content: t.content,
      engagement: t.likes + t.retweets + t.replies,
      hashtags: t.hashtags,
      date: t.createdAt,
    }));

    const prompt = `Analyze these social media posts and generate actionable insights for content creation.

${topic ? `Focus on topic: ${topic}` : ''}

Posts data:
${JSON.stringify(tweetsSummary, null, 2)}

Generate exactly 5 different types of insights:
1. trending_topic: Identify what's currently trending
2. content_suggestion: Suggest specific content ideas
3. engagement_pattern: Analyze what drives engagement
4. optimal_posting_time: Suggest best times to post
5. audience_interest: Identify what the audience cares about

For each insight, provide:
- type: One of the insight types above
- title: A catchy, specific title
- description: Detailed actionable insight (100-200 words)
- metadata: Relevant data points (hashtags, metrics, examples)
- relevanceScore: Score from 0-1 indicating how relevant/actionable

Return ONLY a valid JSON array of insights, no additional text.

Content should be in Turkish.
`;

    try {
      const response = await this.llmService.generateCompletion(
        userId,
        tenantId,
        prompt,
        llmProvider || LLMTypes.OPENAI,
        credentialId,
      );

      // Parse LLM response
      const jsonMatch = response.match(/\[[\s\S]*\]/);
      if (!jsonMatch) {
        throw new Error('Failed to parse LLM response');
      }

      const parsedInsights = JSON.parse(jsonMatch[0]);

      // Convert to Insight entities
      return parsedInsights.map((data: any) => {
        const insight = new Insight();
        insight.userId = userId;
        insight.tenantId = tenantId; // Add tenantId!
        insight.type = data.type as InsightType;
        insight.title = data.title;
        insight.description = data.description;
        insight.metadata = data.metadata;
        insight.relevanceScore = data.relevanceScore || 0.5;
        insight.isRead = false;
        return insight;
      });
    } catch (error) {
      this.logger.error(`LLM analysis failed: ${error.message}`);
      throw error;
    }
  }

  /**
   * Generate post template (Queue-based - returns job ID)
   */
  async generatePostTemplate(dto: PostTemplateDto): Promise<{ jobId: string }> {
    const jobData: GeneratePostJobData = dto;

    const job = await this.aiInsightsQueue.add(
      AI_INSIGHTS_JOBS.GENERATE_POST,
      jobData,
      {
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    );

    this.logger.log(
      `Enqueued post generation job ${job.id} for platform ${dto.platform}`,
    );

    return { jobId: job.id || '' };
  }

  /**
   * Generate post template using LangChain agent with tools (Internal - called by processor)
   */
  async generatePostTemplateInternal(dto: PostTemplateDto): Promise<{
    content: string;
    hashtags: string[];
    platform: string;
    estimatedReach: string;
  }> {
    const {
      insights,
      platform,
      tone = 'engaging',
      includeHashtags = true,
      includeEmojis = true,
      userId = 'system',
      tenantId, // Add this
      llmProvider = LLMTypes.OPENAI,
      credentialId,
    } = dto;

    try {
      // Get the LLM model
      // Get the LLM model
      const model = await this.llmService.getModel(userId, tenantId!, llmProvider, credentialId);

      // Create tools with all three tools including PostGeneratorTool
      const tools = [
        PostGeneratorTool.createTool(this, userId, tenantId!),
        TrendAnalysisTool.createTool(this, userId, tenantId!),
        ContentSuggestionTool.createTool(this, userId, tenantId!),
      ];

      // Create the React agent with LangGraph
      const memory = new MemorySaver();
      const agent = createReactAgent({
        llm: model,
        tools,
        checkpointSaver: memory,
      });

      const prompt = `Generate a compelling social media post for ${platform} using these insights:

${insights.map((insight, idx) => `${idx + 1}. ${insight}`).join('\n')}

Requirements:
- Tone: ${tone}
- Platform: ${platform}
- Include hashtags: ${includeHashtags}
- Include emojis: ${includeEmojis}
- Character limit: ${this.getPlatformLimit(platform)}
- Content MUST be in Turkish language

You have access to tools to analyze trends and get content suggestions. Use them if helpful.

Make it engaging, authentic, and optimized for ${platform}'s audience.
Include suggested hashtags and estimate the potential reach.

Return as JSON with: content, hashtags (array), estimatedReach

`;

      // Invoke the agent
      const config = { configurable: { thread_id: `post-gen-${Date.now()}` } };
      const result = await agent.invoke(
        {
          messages: [new HumanMessage(prompt)],
        },
        config,
      );

      // Extract the final response
      const messages = result.messages;
      const lastMessage = messages[messages.length - 1];
      let responseText = lastMessage.content;

      if (typeof responseText !== 'string') {
        responseText = JSON.stringify(responseText);
      }

      // Parse result
      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        // Fallback: generate directly if agent didn't return proper JSON
        this.logger.warn('Agent did not return JSON, generating directly');
        return await this.generatePostDirectly(dto);
      }

      const postTemplate = JSON.parse(jsonMatch[0]);

      return {
        content: postTemplate.content,
        hashtags: postTemplate.hashtags || [],
        platform,
        estimatedReach: postTemplate.estimatedReach || 'Medium',
      };
    } catch (error) {
      this.logger.error(`Failed to generate post template: ${error.message}`);
      // Fallback to direct generation
      return await this.generatePostDirectly(dto);
    }
  }

  /**
   * Fallback method to generate post directly without agent
   */
  private async generatePostDirectly(dto: PostTemplateDto): Promise<{
    content: string;
    hashtags: string[];
    platform: string;
    estimatedReach: string;
  }> {
    const {
      insights,
      platform,
      tone = 'engaging',
      includeHashtags = true,
      includeEmojis = true,
      userId = 'system',
      tenantId,
      llmProvider = LLMTypes.OPENAI,
      credentialId,
    } = dto;

    const model = await this.llmService.getModel(userId, tenantId!, llmProvider, credentialId);

    const prompt = `Generate a compelling social media post for ${platform} using these insights:

${insights.map((insight, idx) => `${idx + 1}. ${insight}`).join('\n')}

Requirements:
- Tone: ${tone}
- Platform: ${platform}
- Include hashtags: ${includeHashtags}
- Include emojis: ${includeEmojis}
- Character limit: ${this.getPlatformLimit(platform)}
- Content MUST be in Turkish language

Return ONLY a JSON object with: content, hashtags (array), estimatedReach`;

    const response = await model.invoke(prompt);

    let responseText: string;
    if (typeof response === 'string') {
      responseText = response;
    } else if (
      response &&
      typeof response === 'object' &&
      'content' in response
    ) {
      responseText = String(response.content);
    } else {
      responseText = JSON.stringify(response);
    }

    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('Failed to parse response');
    }

    const postTemplate = JSON.parse(jsonMatch[0]);

    return {
      content: postTemplate.content,
      hashtags: postTemplate.hashtags || [],
      platform,
      estimatedReach: postTemplate.estimatedReach || 'Medium',
    };
  }

  /**
   * Analyze current trends
   */
  async analyzeTrends(options: {
    topic?: string;
    timeRange: '24h' | '7d' | '30d';
    minEngagement: number;
    userId?: string;
    tenantId?: string;
    workspaceId?: string;
  }): Promise<any> {
    const { topic, timeRange, minEngagement, tenantId, workspaceId } = options;

    const hoursMap = { '24h': 24, '7d': 168, '30d': 720 };
    const since = new Date();
    since.setHours(since.getHours() - hoursMap[timeRange]);

    const query = this.tweetRepository
      .createQueryBuilder('tweet')
      .where('tweet.createdAt >= :since', { since })
      .andWhere(
        '(tweet.likes + tweet.retweets + tweet.replies) >= :minEngagement',
        { minEngagement },
      );

    // A tweet belongs to a tenant through the profiles that monitor it.
    const link = query
      .subQuery()
      .select('1')
      .from(TweetMonitoredProfile, 'link')
      .innerJoin('link.monitoredProfile', 'profile')
      .where('link.tweetId = tweet.id');
    if (tenantId) link.andWhere('profile.tenantId = :tenantId');
    if (workspaceId) link.andWhere('profile.workspaceId = :workspaceId');
    query.andWhere(`EXISTS ${link.getQuery()}`, { tenantId, workspaceId });

    if (topic) {
      query.andWhere('tweet.content ILIKE :topic', {
        topic: `%${topic}%`,
      });
    }

    const tweets = await query
      .orderBy('tweet.createdAt', 'DESC')
      .take(100)
      .getMany();

    // Analyze hashtags
    const hashtagCounts = new Map<string, number>();
    tweets.forEach((tweet) => {
      tweet.hashtags?.forEach((tag) => {
        hashtagCounts.set(tag, (hashtagCounts.get(tag) || 0) + 1);
      });
    });

    const topHashtags = Array.from(hashtagCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([tag, count]) => ({ tag, count }));

    return {
      totalTweets: tweets.length,
      topHashtags,
      avgEngagement:
        tweets.length > 0
          ? tweets.reduce(
            (sum, t) => sum + t.likes + t.retweets + t.replies,
            0,
          ) / tweets.length
          : 0,
      timeRange,
    };
  }

  /**
   * Generate content suggestions
   */
  async generateContentSuggestions(options: {
    category?: string;
    count: number;
    userId?: string;
    llmProvider?: LLMProvider;
    tenantId?: string;
  }): Promise<string[]> {
    const {
      category,
      count,
      userId = 'system',
      llmProvider = LLMTypes.OPENAI,
      tenantId = 'default-tenant-id',
    } = options;

    const prompt = `Generate ${count} creative content ideas${category ? ` for the ${category} category` : ''}.

Each idea should be:
- Unique and engaging
- Suitable for social media
- Based on current trends
- Actionable for content creators

Return as a JSON array of strings, no additional formatting.`;

    const response = await this.llmService.generateCompletion(
      userId,
      tenantId,
      prompt,
      llmProvider,
    );
    const jsonMatch = response.match(/\[[\s\S]*\]/);

    if (!jsonMatch) {
      throw new Error('Failed to parse content suggestions');
    }

    return JSON.parse(jsonMatch[0]);
  }

  private getPlatformLimit(platform: string): number {
    const limits = {
      twitter: 280,
      instagram: 2200,
      facebook: 63206,
      linkedin: 3000,
    };
    return limits[platform] || 280;
  }

  /**
   * Get insights for a user's organization
   */
  async getInsightsForUser(
    userId: string,
    tenantId: string,
    limit = 20,
    workspaceId?: string,
  ): Promise<Insight[]> {
    // All insights of the workspace (not just the user's insights)
    // Order by createdAt first (newest) then by relevance as secondary
    if (!workspaceId) return [];
    return this.insightRepository.find({
      where: { tenantId, workspaceId },
      order: { createdAt: 'DESC', relevanceScore: 'DESC' },
      take: limit,
      relations: ['user'], // Include user relation to show who created each insight
    });
  }

  /**
   * Mark an insight as read
   */
  async markInsightAsRead(insightId: string, tenantId: string, access: WorkspaceAccess = 'all'): Promise<Insight> {
    const insight = await this.insightRepository.findOne({
      where: { id: insightId, tenantId },
    });

    // An insight of a branch without access is "not found"
    if (!insight || !reaches(access, insight.workspaceId)) {
      throw new Error('Insight not found or unauthorized');
    }

    insight.isRead = true;
    return this.insightRepository.save(insight);
  }

  /**
   * Index all tweets of a tenant again. The old entries stay in the vector
   * database until the new ones replace them, so the search always works.
   */
  async reindexTenantTweets(tenantId: string): Promise<{ profileCount: number }> {
    const profiles = await this.monitoredProfileRepository.find({
      where: { tenantId, isActive: true },
      select: ['id'],
    });
    if (profiles.length === 0) return { profileCount: 0 };

    const update = this.tweetRepository
      .createQueryBuilder()
      .update(Tweet)
      .set({ isIndexedInVector: false });
    const links = this.tweetMonitoredProfileRepository
      .createQueryBuilder('link')
      .select('link.tweetId')
      .where('link.monitoredProfileId IN (:...profileIds)')
      .getQuery();
    await update
      .where(`id IN (${links})`, { profileIds: profiles.map((p) => p.id) })
      .execute();

    for (const profile of profiles) await this.queueIndexTweets(profile.id);
    return { profileCount: profiles.length };
  }
}
