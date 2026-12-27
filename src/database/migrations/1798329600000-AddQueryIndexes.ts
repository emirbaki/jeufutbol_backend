import { MigrationInterface, QueryRunner } from "typeorm";

const INDEXES: { name: string; table: string; columns: string[] }[] = [
    { name: 'IDX_published_posts_post', table: 'published_posts', columns: ['postId'] },
    { name: 'IDX_published_posts_tenant_date', table: 'published_posts', columns: ['tenantId', 'publishedAt'] },
    { name: 'IDX_tweets_created', table: 'tweets', columns: ['createdAt'] },
    { name: 'IDX_tweet_monitored_profile_monitoredProfileId', table: 'tweet_monitored_profiles', columns: ['monitoredProfileId'] },
    { name: 'IDX_post_analytics_post_date', table: 'post_analytics', columns: ['publishedPostId', 'fetchedAt'] },
    { name: 'IDX_chat_messages_session_date', table: 'chat_messages', columns: ['sessionId', 'createdAt'] },
    { name: 'IDX_chat_sessions_user_workspace', table: 'chat_sessions', columns: ['userId', 'workspaceId'] },
];

export class AddQueryIndexes1798329600000 implements MigrationInterface {
    name = 'AddQueryIndexes1798329600000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        for (const { name, table, columns } of INDEXES) {
            // No migration makes the chat tables. A missing table must not stop the start of the app.
            if (!(await queryRunner.hasTable(table))) continue;
            const list = columns.map((c) => `"${c}"`).join(', ');
            // An older migration or schema sync can have made the index already.
            await queryRunner.query(`CREATE INDEX IF NOT EXISTS "${name}" ON "${table}" (${list})`);
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        for (const { name } of INDEXES) {
            // The migration of the link table made this one.
            if (name === 'IDX_tweet_monitored_profile_monitoredProfileId') continue;
            await queryRunner.query(`DROP INDEX IF EXISTS "${name}"`);
        }
    }

}
