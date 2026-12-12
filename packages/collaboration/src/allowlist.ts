import type { AppConfig, Db } from '@learnn/shared'

type ChannelSeed = Pick<AppConfig['channel'], 'channelId' | 'allowlist' | 'admins'>

export const ALLOWLIST_MIGRATION = `CREATE TABLE IF NOT EXISTS allowlist (
   channel_id TEXT NOT NULL,
   slack_user_id TEXT NOT NULL,
   is_allowed INTEGER NOT NULL DEFAULT 0 CHECK (is_allowed IN (0, 1)),
   is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
   PRIMARY KEY (channel_id, slack_user_id),
   CHECK (is_allowed OR is_admin)
 );
 CREATE TABLE IF NOT EXISTS allowlist_seeds (channel_id TEXT PRIMARY KEY NOT NULL)`

export function runAllowlistMigration(db: Db): void {
  db.exec(ALLOWLIST_MIGRATION)
}

export class SqliteAllowlistStore {
  constructor(private readonly db: Db) {}

  /** Keep the seed marker even when an admin revokes every grant. */
  seedFromConfig({ channelId, allowlist, admins }: ChannelSeed): void {
    if (!allowlist.length && !admins.length) return
    this.db.transaction(() => {
      const marker = this.db
        .prepare('INSERT INTO allowlist_seeds (channel_id) VALUES (?) ON CONFLICT DO NOTHING')
        .run(channelId)
      if (!marker.changes) return

      const insert = this.db.prepare(
        `INSERT INTO allowlist (channel_id, slack_user_id, is_allowed, is_admin)
         VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      const allowed = new Set(allowlist)
      const adminIds = new Set(admins)
      for (const id of new Set([...allowlist, ...admins])) {
        insert.run(channelId, id, Number(allowed.has(id)), Number(adminIds.has(id)))
      }
    })()
  }

  isAllowed(channelId: string, slackUserId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          'SELECT 1 FROM allowlist WHERE channel_id = ? AND slack_user_id = ? AND (is_allowed = 1 OR is_admin = 1)',
        )
        .get(channelId, slackUserId),
    )
  }
}
