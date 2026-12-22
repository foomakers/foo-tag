import { type AppConfig } from '@learnn/shared'
import { type Db } from '@learnn/storage-sqlite'

type ChannelSeed = Pick<AppConfig['channels'][number], 'channelId' | 'allowlist' | 'admins'>

export type AllowlistGrant = 'allowlist' | 'admin'

export interface AllowlistEntry {
  slackUserId: string
  isAdmin: boolean
}

export interface AllowlistStore {
  list(channelId: string): AllowlistEntry[]
  add(channelId: string, slackUserId: string, grant: AllowlistGrant): void
  remove(channelId: string, slackUserId: string, grant: AllowlistGrant): void
  /** Either an explicit grant or admin status permits use. */
  isAllowed(channelId: string, slackUserId: string): boolean
  isAdmin(channelId: string, slackUserId: string): boolean
}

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

export class SqliteAllowlistStore implements AllowlistStore {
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

  list(channelId: string): AllowlistEntry[] {
    const rows = this.db
      .prepare(
        'SELECT slack_user_id, is_admin FROM allowlist WHERE channel_id = ? ORDER BY slack_user_id',
      )
      .all(channelId) as { slack_user_id: string; is_admin: number }[]
    return rows.map(row => ({ slackUserId: row.slack_user_id, isAdmin: row.is_admin === 1 }))
  }

  add(channelId: string, slackUserId: string, grant: AllowlistGrant): void {
    const column = grant === 'admin' ? 'is_admin' : 'is_allowed'
    this.db
      .prepare(
        `INSERT INTO allowlist (channel_id, slack_user_id, ${column}) VALUES (?, ?, 1)
         ON CONFLICT(channel_id, slack_user_id) DO UPDATE SET ${column} = 1`,
      )
      .run(channelId, slackUserId)
  }

  remove(channelId: string, slackUserId: string, grant: AllowlistGrant): void {
    const column = grant === 'admin' ? 'is_admin' : 'is_allowed'
    const other = grant === 'admin' ? 'is_allowed' : 'is_admin'
    this.db.transaction(() => {
      this.db
        .prepare(
          `DELETE FROM allowlist WHERE channel_id = ? AND slack_user_id = ? AND ${other} = 0`,
        )
        .run(channelId, slackUserId)
      this.db
        .prepare(`UPDATE allowlist SET ${column} = 0 WHERE channel_id = ? AND slack_user_id = ?`)
        .run(channelId, slackUserId)
    })()
  }

  private lookup(channelId: string, slackUserId: string) {
    return this.db
      .prepare('SELECT is_admin FROM allowlist WHERE channel_id = ? AND slack_user_id = ?')
      .get(channelId, slackUserId) as { is_admin: number } | undefined
  }

  isAllowed(channelId: string, slackUserId: string): boolean {
    return this.lookup(channelId, slackUserId) !== undefined
  }

  isAdmin(channelId: string, slackUserId: string): boolean {
    return this.lookup(channelId, slackUserId)?.is_admin === 1
  }

  /** Operator-level check for commands not scoped to a channel (e.g. `agent op`). */
  isAdminAnywhere(slackUserId: string): boolean {
    return (
      this.db
        .prepare('SELECT 1 FROM allowlist WHERE slack_user_id = ? AND is_admin = 1 LIMIT 1')
        .get(slackUserId) !== undefined
    )
  }
}
