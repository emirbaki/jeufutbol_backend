import { Repository } from 'typeorm';
import { Tweet } from '../entities/tweet.entity';
import { TweetMonitoredProfile } from '../entities/tweet-monitored-profile.entity';

/**
 * The newest tweets of some monitored profiles, each tweet once.
 * The database sorts and limits, so old tweets never reach the memory.
 */
export async function findLatestTweets(
  tweets: Repository<Tweet>,
  monitoredProfileIds: string[],
  options: { limit: number; offset?: number; since?: Date },
): Promise<Tweet[]> {
  if (monitoredProfileIds.length === 0) return [];

  const query = tweets.createQueryBuilder('tweet');
  // EXISTS and not a join: a tweet that two profiles share must count once for the limit.
  const link = query
    .subQuery()
    .select('1')
    .from(TweetMonitoredProfile, 'link')
    .where('link.tweetId = tweet.id')
    .andWhere('link.monitoredProfileId IN (:...monitoredProfileIds)')
    .getQuery();
  query.where(`EXISTS ${link}`, { monitoredProfileIds });
  if (options.since) query.andWhere('tweet.createdAt >= :since', { since: options.since });

  return query
    .orderBy('tweet.createdAt', 'DESC')
    .addOrderBy('tweet.id', 'DESC')
    .limit(options.limit)
    .offset(options.offset ?? 0)
    .getMany();
}
