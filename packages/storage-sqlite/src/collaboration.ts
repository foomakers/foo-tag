import {
  type AllowlistEntry,
  type AllowlistGrant,
  type AllowlistStore,
  type AnswerOutcome,
  type ChannelSeed,
  type Click,
  type ClosedRepositoryNotice,
  type CollaborationReads,
  type CollaborationStore,
  type ChatIdentity,
  type ChatUser,
  type ConsoleIdentityStore,
  type ConsoleSession,
  type ConsoleUser,
  type GoogleAccount,
  type IdentityLink,
  type IdentityLinkStore,
  type LinkAttempt,
  type LinkOutcome,
  type ConversationQuery,
  type DeliveredHistoryQuery,
  type DeliveryRow,
  type EditOutcome,
  type GrantChange,
  type InputCandidate,
  type InputKey,
  type InputStore,
  type InputTrace,
  type LegacyThreadQueue,
  type MessageKey,
  type MessageOrigin,
  type OrgAdminChange,
  type OrgGrantChange,
  type OrgRoleStore,
  type Origin,
  type PendingInputs,
  type PrepareInput,
  type PublishLedger,
  type Question,
  type QuestionStore,
  type RaiseQuestion,
  type Readable,
  type UncertainRepositoryNotice,
  type RegisterResult,
  type RemoveOutcome,
  type ThreadKey,
  type ThreadSettings,
  type ThreadSettingsStore,
  type SandboxLock,
  lockedFields,
  threadSettingsPatchSchema,
  isAllowedAnswerer,
} from '@learnn/shared'
import type { Db } from './open.js'
import { isoUtc, readIfPresent, tableColumns } from './read.js'

export const QUEUED_PARTICIPANTS_SCHEMA = `CREATE TABLE IF NOT EXISTS queued_participants (
  team_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL, author_id TEXT NOT NULL,
  PRIMARY KEY(team_id, channel_id, thread_ts, author_id))`

/** Compare timestamp seconds and fractional digits separately, preserving all precision. */
function newerEdit(previous: string | null, incoming?: string): boolean {
  if (incoming === undefined) return previous === null
  if (!/^\d+(?:\.\d+)?$/.test(incoming)) return false
  if (previous === null) return true
  const [a = '0', fraction = ''] = incoming.split('.')
  const [b = '0', prior = ''] = previous.split('.')
  if (BigInt(a) !== BigInt(b)) return BigInt(a) > BigInt(b)
  return fraction.padEnd(prior.length, '0') > prior.padEnd(fraction.length, '0')
}

type Row = {
  team_id: string
  channel_id: string
  event_id: string
  thread_ts: string
  text: string
  author_id: string | null
  event_ts: string
  message_ts: string | null
  attachment_notice_pending: number
  addressed: number | null
  passive: number
}

const COLS =
  'team_id, channel_id, event_id, thread_ts, text, author_id, event_ts, message_ts, attachment_notice_pending, addressed, passive'

const DELIVERED = "revoked_at IS NULL AND state IN ('consumed', 'completed')"
const SEND_TS = 'CAST(event_ts AS REAL)'
const UNCERTAIN_NOTICE = `repository_notice IS NOT NULL AND repository_notice_claimed = 1
         AND repository_notice_confirmed = 0 AND repository_notice_closed_at IS NULL`

const toCandidate = (r: Row): InputCandidate => ({
  teamId: r.team_id,
  channelId: r.channel_id,
  eventId: r.event_id,
  threadTs: r.thread_ts,
  text: r.text,
  ...(r.author_id === null ? {} : { authorId: r.author_id }),
  ...(r.event_ts === '' ? {} : { eventTs: r.event_ts }),
  ...(r.message_ts === null ? {} : { messageTs: r.message_ts }),
  ...(r.addressed === null ? {} : { addressed: r.addressed === 1 }),
  ...(r.attachment_notice_pending && { attachmentNoticePending: true }),
  ...(r.passive && { passive: true }),
})

/** Registers mention inputs, collapsing delivery retries via the idempotency key. */
export class SqliteInputStore implements InputStore {
  constructor(private readonly db: Db) {
    const cols = db.prepare('PRAGMA table_info(inputs)').all() as { name: string }[]
    if (!cols.some(c => c.name === 'processed')) {
      db.exec('ALTER TABLE inputs ADD COLUMN processed INTEGER NOT NULL DEFAULT 0')
      // rows predating the column were handled by the previous release
      db.exec('UPDATE inputs SET processed = 1')
    }
    for (const ddl of [
      'author_id TEXT',
      "event_ts TEXT NOT NULL DEFAULT ''",
      'message_ts TEXT',
      'addressed INTEGER',
      'attachment_notice_pending INTEGER NOT NULL DEFAULT 0',
      'passive INTEGER NOT NULL DEFAULT 0',
      "state TEXT NOT NULL DEFAULT 'pending'",
      'prior_text TEXT',
      'edited_ts TEXT',
      'consumed_at TEXT',
      'revoked_at TEXT',
      'repository_notice TEXT',
      'repository_notice_claimed INTEGER NOT NULL DEFAULT 0',
      'repository_notice_claim_id TEXT',
      'repository_notice_claimed_at TEXT',
      'repository_notice_confirmed INTEGER NOT NULL DEFAULT 0',
      'repository_notice_closed_by TEXT',
      'repository_notice_closed_at TEXT',
      'repository_notice_declaration TEXT',
    ]) {
      const name = ddl.split(' ')[0]
      if (!cols.some(c => c.name === name)) {
        db.exec(`ALTER TABLE inputs ADD COLUMN ${ddl}`)
        if (name === 'state') db.exec("UPDATE inputs SET state = 'completed' WHERE processed = 1")
      }
    }
    // Older releases stored the message ts in event_ts alone.
    db.exec("UPDATE inputs SET message_ts = event_ts WHERE message_ts IS NULL AND event_ts != ''")
    db.exec(`CREATE INDEX IF NOT EXISTS inputs_delivered_history
      ON inputs (team_id, channel_id, thread_ts, ${SEND_TS}, event_id) WHERE ${DELIVERED}`)
  }

  private find(key: MessageKey) {
    if (key.messageTs === '') return undefined
    const thread = key.threadTs === undefined ? [] : [key.threadTs]
    return this.db
      .prepare(
        `SELECT id, state, consumed_at, edited_ts, ${COLS} FROM inputs
         WHERE team_id = ? AND channel_id = ? AND message_ts = ? AND revoked_at IS NULL
         ${thread.length ? 'AND thread_ts = ?' : ''} LIMIT 1`,
      )
      .get(key.teamId, key.channelId, key.messageTs, ...thread) as
      | (Row & { id: number; state: string; consumed_at: string | null; edited_ts: string | null })
      | undefined
  }

  async findByMessageTs(key: MessageKey): Promise<InputCandidate | undefined> {
    const row = this.find(key)
    return row && toCandidate(row)
  }

  private findForChange(key: MessageKey) {
    const row = this.find(key)
    if (!row || (row.author_id && row.author_id !== key.userId)) return undefined
    const delivered =
      row.consumed_at !== null || (row.state !== 'pending' && row.state !== 'leased')
    return { id: row.id, editedTs: row.edited_ts, delivered, passive: row.passive === 1 }
  }

  async edit(key: MessageKey, text: string): Promise<EditOutcome> {
    return this.db.transaction((): EditOutcome => {
      const row = this.findForChange(key)
      if (!row) return 'unknown'
      if (row.delivered && !row.passive) return 'acted-on'
      if (!newerEdit(row.editedTs, key.editedTs)) return 'unknown'
      this.db
        .prepare(
          'UPDATE inputs SET prior_text = CASE WHEN passive = 0 THEN text END, text = ?, edited_ts = ? WHERE id = ?',
        )
        .run(text, key.editedTs ?? null, row.id)
      if (!row.passive && key.botUserId) {
        this.db
          .prepare('UPDATE pending_inputs SET bot_user_id = ? WHERE input_id = ?')
          .run(key.botUserId, row.id)
      }
      return 'replaced'
    })()
  }

  async remove(key: MessageKey): Promise<RemoveOutcome> {
    return this.db.transaction((): RemoveOutcome => {
      const row = this.findForChange(key)
      if (row === undefined) return 'unknown'
      if (!row.delivered) {
        this.db.prepare('DELETE FROM inputs WHERE id = ?').run(row.id)
        return 'removed'
      }
      this.db.prepare("UPDATE inputs SET revoked_at = datetime('now') WHERE id = ?").run(row.id)
      return 'revoked'
    })()
  }

  async recordMention(thread: ThreadKey, mentionedAtMs: number): Promise<void> {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO thread_follow_mentions (team_id, channel_id, thread_ts, mentioned_at_ms)
         VALUES (?, ?, ?, ?)`,
      )
      .run(thread.teamId, thread.channelId, thread.threadTs, mentionedAtMs)
  }

  async isFollowing(thread: ThreadKey, atMs: number, durationMs: number): Promise<boolean> {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM thread_follow_mentions
           WHERE team_id = ? AND channel_id = ? AND thread_ts = ?
             AND mentioned_at_ms <= ? AND mentioned_at_ms > ? LIMIT 1`,
        )
        .get(thread.teamId, thread.channelId, thread.threadTs, atMs, atMs - durationMs) !==
      undefined
    )
  }

  /** Whether this author already addressed the bot in this thread. */
  async hasAddressed(key: ThreadKey & { authorId: string }): Promise<boolean> {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM inputs WHERE team_id = ? AND channel_id = ? AND thread_ts = ?
           AND author_id = ? AND revoked_at IS NULL AND passive = 0 LIMIT 1`,
        )
        .get(key.teamId, key.channelId, key.threadTs, key.authorId) !== undefined
    )
  }

  async rejectWithRepositoryNotice(input: InputKey, text: string): Promise<boolean> {
    const now = new Date().toISOString()
    return this.db.transaction(() => {
      const row = this.db
        .prepare<[string, string, string, string, string, string], { id: number }>(
          `UPDATE inputs SET state = 'completed', processed = 1, consumed_at = ?,
       revoked_at = ?, repository_notice = ?
       WHERE team_id = ? AND channel_id = ? AND event_id = ? AND state IN ('pending', 'leased')
       AND revoked_at IS NULL AND consumed_at IS NULL RETURNING id`,
        )
        .get(now, now, text, input.teamId, input.channelId, input.eventId)
      if (!row) return false
      this.db.prepare('DELETE FROM pending_inputs WHERE input_id = ?').run(row.id)
      return true
    })()
  }

  async claimRepositoryNotice(
    input: InputKey,
    claimId: string,
  ): Promise<string | false | undefined> {
    const key = [input.teamId, input.channelId, input.eventId] as const
    const notice = this.db
      .prepare<[string, string, string, string, string, string], { repository_notice: string }>(
        `UPDATE inputs SET repository_notice_claimed = 1, repository_notice_claim_id = ?,
         repository_notice_claimed_at = ?
       WHERE team_id = ? AND channel_id = ? AND event_id = ?
       AND repository_notice IS NOT NULL AND repository_notice_confirmed = 0
       AND repository_notice_closed_at IS NULL
       AND (repository_notice_claimed = 0 OR repository_notice_claim_id = ?)
       RETURNING repository_notice`,
      )
      .get(claimId, new Date().toISOString(), ...key, claimId)
    if (notice) return notice.repository_notice
    const exists = this.db
      .prepare(
        `SELECT 1 FROM inputs WHERE team_id = ? AND channel_id = ? AND event_id = ?
       AND repository_notice IS NOT NULL`,
      )
      .get(...key)
    return exists ? false : undefined
  }

  async releaseRepositoryNotice(input: InputKey, claimId: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE inputs SET repository_notice_claimed = 0, repository_notice_claim_id = NULL,
         repository_notice_claimed_at = NULL
       WHERE team_id = ? AND channel_id = ? AND event_id = ? AND repository_notice_claim_id = ?
       AND repository_notice_closed_at IS NULL`,
      )
      .run(input.teamId, input.channelId, input.eventId, claimId)
  }

  async confirmRepositoryNotice(input: InputKey, claimId: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE inputs SET repository_notice_confirmed = 1
       WHERE team_id = ? AND channel_id = ? AND event_id = ? AND repository_notice_claim_id = ?`,
      )
      .run(input.teamId, input.channelId, input.eventId, claimId)
  }

  async closeUncertainRepositoryNotices(
    thread: ThreadKey,
    by: { operatorId: string; declaration: string },
  ): Promise<ClosedRepositoryNotice[]> {
    return this.db
      .prepare<string[], ClosedRepositoryNotice>(
        `UPDATE inputs SET repository_notice_closed_by = ?, repository_notice_closed_at = ?,
         repository_notice_declaration = ?
       WHERE team_id = ? AND channel_id = ? AND thread_ts = ? AND ${UNCERTAIN_NOTICE}
       RETURNING team_id AS teamId, channel_id AS channelId, thread_ts AS threadTs,
         event_id AS eventId, repository_notice_closed_by AS closedBy,
         repository_notice_closed_at AS closedAt, repository_notice_declaration AS declaration`,
      )
      .all(
        by.operatorId,
        new Date().toISOString(),
        by.declaration,
        thread.teamId,
        thread.channelId,
        thread.threadTs,
      )
  }

  async markProcessed(input: InputKey): Promise<void> {
    this.db
      .prepare(
        "UPDATE inputs SET processed = 1, state = 'completed' WHERE team_id = ? AND channel_id = ? AND event_id = ?",
      )
      .run(input.teamId, input.channelId, input.eventId)
  }

  private move(input: InputKey, from: string, update: string) {
    const live = from === 'consumed' ? '' : 'AND revoked_at IS NULL AND consumed_at IS NULL'
    return this.db
      .prepare<[string, string, string, string], { id: number; text: string }>(
        `UPDATE inputs SET ${update}
         WHERE team_id = ? AND channel_id = ? AND event_id = ? AND state = ? ${live}
         RETURNING id, text`,
      )
      .get(input.teamId, input.channelId, input.eventId, from)
  }

  async lease(input: InputKey): Promise<boolean> {
    return this.leaseRow(input)
  }

  private leaseRow(input: InputKey): boolean {
    return this.move(input, 'pending', "state = 'leased'") !== undefined
  }

  async consume(input: InputKey): Promise<boolean> {
    return (await this.consumeText(input)) !== undefined
  }

  async consumeText(
    input: InputKey,
    accept?: (text: string) => boolean,
  ): Promise<string | undefined> {
    return this.db.transaction(() => {
      if (accept) {
        const latest = this.db
          .prepare<
            [string, string, string],
            { text: string }
          >('SELECT text FROM inputs WHERE team_id = ? AND channel_id = ? AND event_id = ?')
          .get(input.teamId, input.channelId, input.eventId)
        if (latest && !accept(latest.text)) return undefined
      }
      const row = this.move(input, 'leased', "state = 'consumed', consumed_at = datetime('now')")
      if (row) this.db.prepare('DELETE FROM pending_inputs WHERE input_id = ?').run(row.id)
      return row?.text
    })()
  }

  async complete(input: InputKey): Promise<boolean> {
    return this.move(input, 'consumed', "state = 'completed', processed = 1") !== undefined
  }

  async leaseConversation(conv: ThreadKey): Promise<InputCandidate[]> {
    return this.db.transaction(() =>
      (
        this.db
          .prepare(
            `SELECT ${COLS} FROM inputs WHERE team_id = ? AND channel_id = ? AND thread_ts = ?
             AND state = 'pending' AND revoked_at IS NULL AND consumed_at IS NULL
             ORDER BY event_ts, event_id`,
          )
          .all(conv.teamId, conv.channelId, conv.threadTs) as Row[]
      )
        .map(toCandidate)
        .filter(c => this.leaseRow(c)),
    )()
  }

  async recoverLeased(): Promise<number> {
    return this.db
      .prepare(
        `UPDATE inputs SET state = 'pending'
         WHERE state = 'leased' AND revoked_at IS NULL AND consumed_at IS NULL`,
      )
      .run().changes
  }

  async pendingCount(channelId: string, threadTs: string): Promise<number> {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM inputs
         WHERE channel_id = ? AND thread_ts = ? AND processed = 0 AND revoked_at IS NULL`,
      )
      .get(channelId, threadTs) as { n: number }
    return row.n
  }

  async register(input: InputCandidate): Promise<RegisterResult> {
    const passive = input.passive === true
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO inputs (${COLS}, state, processed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.teamId,
        input.channelId,
        input.eventId,
        input.threadTs,
        input.text,
        input.authorId ?? null,
        input.eventTs ?? '',
        input.messageTs ?? input.eventTs ?? null,
        Number(input.attachmentNoticePending ?? false),
        input.addressed === undefined ? null : Number(input.addressed),
        Number(passive),
        passive ? 'completed' : 'pending',
        Number(passive),
      )
    return result.changes === 1
      ? { isNew: true, inputId: Number(result.lastInsertRowid) }
      : { isNew: false }
  }

  async takeAttachmentNotice(input: InputKey): Promise<boolean> {
    const result = this.db
      .prepare(
        `UPDATE inputs SET attachment_notice_pending = 0
         WHERE team_id = ? AND channel_id = ? AND event_id = ? AND attachment_notice_pending = 1`,
      )
      .run(input.teamId, input.channelId, input.eventId)
    return result.changes === 1
  }

  async restoreAttachmentNotice(input: InputKey): Promise<void> {
    this.db
      .prepare(
        `UPDATE inputs SET attachment_notice_pending = 1
         WHERE team_id = ? AND channel_id = ? AND event_id = ?`,
      )
      .run(input.teamId, input.channelId, input.eventId)
  }

  async readConversation(q: ConversationQuery): Promise<InputCandidate[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT ${COLS} FROM inputs
           WHERE team_id = ? AND channel_id = ? AND thread_ts = ?
             ${q.excludeRevoked ? 'AND revoked_at IS NULL' : ''}
             ${q.deliveredOnly ? "AND state IN ('consumed', 'completed')" : ''}
             AND (? IS NULL OR id < COALESCE(
               (SELECT id FROM inputs WHERE team_id = ? AND channel_id = ? AND event_id = ?), 9223372036854775807))
           ORDER BY event_ts DESC, event_id DESC LIMIT ?)
         ORDER BY event_ts, event_id`,
      )
      .all(
        q.teamId,
        q.channelId,
        q.threadTs,
        q.beforeEventId ?? null,
        q.teamId,
        q.channelId,
        q.beforeEventId ?? null,
        Math.max(0, q.limit),
      ) as Row[]
    return rows.map(toCandidate)
  }

  async *readDeliveredHistory(q: DeliveredHistoryQuery): AsyncIterable<InputCandidate> {
    const statement = this.db.prepare(
      `SELECT ${COLS} FROM inputs
       WHERE team_id = @teamId AND channel_id = @channelId AND thread_ts = @threadTs
         AND ${DELIVERED} AND id < @inputId
         AND (${SEND_TS}, event_id) < (@ts, @eventId)
       ORDER BY ${SEND_TS} DESC, event_id DESC LIMIT @pageSize`,
    )
    let { eventTs, eventId } = q.before
    for (;;) {
      const rows = statement.all({
        ...q,
        inputId: q.before.inputId,
        ts: Number(eventTs),
        eventId,
      }) as Row[]
      yield* rows.map(toCandidate)
      const last = rows.at(-1)
      if (!last || rows.length < q.pageSize) return
      eventTs = last.event_ts
      eventId = last.event_id
    }
  }

  async count(): Promise<number> {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM inputs').get() as { n: number }).n
  }
}

type PendingRow = {
  id: number | null
  state?: string | null
  text: string | null
  standalone: string
  bot_user_id: string | null
}

const STANDALONE_MESSAGE = `input_id IS NULL AND channel_id = @channelId AND message_ts = @messageTs
  AND (team_id IS NULL OR team_id = @teamId)
  AND (@threadTs IS NULL OR thread_ts IS NULL OR thread_ts = @threadTs)
  AND (@legacy OR author_id IS NULL OR author_id = @userId)`

function messageKey(channelId: string, messageTs: string, change?: MessageKey) {
  return {
    channelId,
    messageTs,
    teamId: change?.teamId ?? null,
    threadTs: change?.threadTs ?? null,
    userId: change?.userId ?? null,
    legacy: Number(change === undefined),
  }
}

/** Durable SQLite-backed {@link PendingInputs}; order is the autoincrement `seq`. */
export class SqlitePendingInputs implements PendingInputs {
  constructor(private readonly db: Db) {
    db.exec(QUEUED_PARTICIPANTS_SCHEMA)
  }

  async append(jobId: string, text: string, origin?: Origin, botUserId?: string): Promise<boolean> {
    return this.db.transaction(() => {
      const first = this.pendingRows(jobId).length === 0
      this.enqueue(jobId, text, origin, botUserId)
      return first
    })()
  }

  private enqueue(jobId: string, text: string, origin?: Origin, botUserId?: string): void {
    const botId = botUserId ?? null
    if (origin && 'inputId' in origin) {
      this.db
        .prepare(
          "INSERT INTO pending_inputs (job_id, text, input_id, bot_user_id) VALUES (?, '', ?, ?)",
        )
        .run(jobId, origin.inputId, botId)
      return
    }
    this.appendMessage(jobId, text, origin ?? {}, botId)
    this.recordParticipant(origin ?? {})
  }

  private appendMessage(jobId: string, text: string, origin: MessageOrigin, botId: string | null) {
    this.db
      .prepare(
        `INSERT INTO pending_inputs (job_id, text, channel_id, message_ts, team_id, thread_ts, author_id, bot_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        jobId,
        text,
        origin.channelId ?? null,
        origin.messageTs ?? null,
        origin.teamId ?? null,
        origin.threadTs ?? null,
        origin.userId ?? null,
        botId,
      )
  }

  private recordParticipant({ teamId, channelId, threadTs, userId }: MessageOrigin) {
    if (!teamId || !channelId || !threadTs || !userId) return
    try {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO queued_participants
          (team_id, channel_id, thread_ts, author_id) VALUES (?, ?, ?, ?)`,
        )
        .run(teamId, channelId, threadTs, userId)
    } catch {
      // Participant telemetry is optional. The queued input must survive its failure.
    }
  }

  async takeNext(conversation: ThreadKey): Promise<InputCandidate | undefined> {
    // Choose the head before checking its lease. A command in flight can still become text.
    const row = this.db
      .prepare<[string, string, string], Row>(
        `UPDATE inputs SET state = 'leased' WHERE state = 'pending' AND id = (
           SELECT i.id FROM pending_inputs p JOIN inputs i ON i.id = p.input_id
           WHERE i.team_id = ? AND i.channel_id = ? AND i.thread_ts = ?
             AND i.state IN ('pending', 'leased') AND i.revoked_at IS NULL AND i.consumed_at IS NULL
           ORDER BY p.seq LIMIT 1
         ) RETURNING *`,
      )
      .get(conversation.teamId, conversation.channelId, conversation.threadTs)
    return row && toCandidate(row)
  }

  async release(input: InputKey): Promise<boolean> {
    const result = this.db
      .prepare(
        `UPDATE inputs SET state = 'pending' WHERE team_id = ? AND channel_id = ? AND event_id = ?
         AND state = 'leased' AND revoked_at IS NULL AND consumed_at IS NULL`,
      )
      .run(input.teamId, input.channelId, input.eventId)
    return result.changes === 1
  }

  async edit(
    channelId: string,
    messageTs: string,
    text: string,
    change?: MessageKey,
  ): Promise<'replaced' | 'unknown'> {
    const editedTs = change?.editedTs
    const key = messageKey(channelId, messageTs, change)
    // An unthreaded edit targets the root. A deletion can omit the root entirely.
    if (change) key.threadTs ??= messageTs
    return this.db.transaction((): 'replaced' | 'unknown' => {
      const row = this.db
        .prepare(`SELECT seq, edited_ts FROM pending_inputs WHERE ${STANDALONE_MESSAGE}`)
        .get(key) as { seq: number; edited_ts: string | null } | undefined
      if (!row || !newerEdit(row.edited_ts, editedTs)) return 'unknown'
      this.db
        .prepare(
          `UPDATE pending_inputs SET prior_text = text, text = ?, edited_ts = ?,
           bot_user_id = COALESCE(?, bot_user_id) WHERE seq = ?`,
        )
        .run(text, editedTs ?? null, change?.botUserId ?? null, row.seq)
      return 'replaced'
    })()
  }
  async remove(
    channelId: string,
    messageTs: string,
    change?: MessageKey,
  ): Promise<'removed' | 'unknown'> {
    const r = this.db
      .prepare(`DELETE FROM pending_inputs WHERE ${STANDALONE_MESSAGE}`)
      .run(messageKey(channelId, messageTs, change))
    return r.changes > 0 ? 'removed' : 'unknown'
  }

  private pendingRows(jobId: string) {
    const rows = this.db
      .prepare<[string], PendingRow>(
        `SELECT i.*, p.text AS standalone, p.bot_user_id FROM pending_inputs p
         LEFT JOIN inputs i ON i.id = p.input_id WHERE p.job_id = ?
         AND i.revoked_at IS NULL AND i.consumed_at IS NULL ORDER BY p.seq`,
      )
      .all(jobId)
    return rows.filter(r => r.state !== 'leased')
  }

  async listPending(jobId: string): Promise<string[]> {
    return this.pendingRows(jobId).map(r => r.text ?? r.standalone)
  }

  async countPending(
    jobId: string,
    previousId?: string,
    legacyThread?: LegacyThreadQueue,
  ): Promise<number> {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM pending_inputs WHERE job_id IN (?, ?)
        OR (job_id = ? AND team_id = ? AND channel_id = ? AND thread_ts = ?)`,
      )
      .get(
        jobId,
        previousId ?? jobId,
        legacyThread?.jobId ?? null,
        legacyThread?.teamId ?? null,
        legacyThread?.channelId ?? null,
        legacyThread?.threadTs ?? null,
      ) as { n: number }
    return row.n
  }

  async clearPending(jobId: string): Promise<void> {
    this.db.prepare('DELETE FROM pending_inputs WHERE job_id = ?').run(jobId)
  }

  async takePending(jobId: string, prepare: PrepareInput = text => text): Promise<string[]> {
    return this.db.transaction(() => {
      const texts = this.pendingRows(jobId).flatMap(row => {
        const text = prepare(row.text ?? row.standalone, row.bot_user_id ?? undefined)
        if (text === undefined) {
          if (row.id !== null) {
            this.db.prepare("DELETE FROM inputs WHERE id = ? AND state = 'pending'").run(row.id)
          }
          return []
        }
        if (row.id === null) return [text]
        const result = this.db
          .prepare(
            `UPDATE inputs SET state = 'consumed', consumed_at = datetime('now')
             WHERE id = ? AND state = 'pending' AND revoked_at IS NULL AND consumed_at IS NULL`,
          )
          .run(row.id)
        return result.changes ? [text] : []
      })
      // An in-flight lease still needs its queue link if dispatch fails.
      this.db
        .prepare(
          `DELETE FROM pending_inputs WHERE job_id = ? AND NOT EXISTS (
             SELECT 1 FROM inputs WHERE id = pending_inputs.input_id
               AND consumed_at IS NULL AND revoked_at IS NULL
           )`,
        )
        .run(jobId)
      return texts
    })()
  }
  async forDelivery(
    jobId: string,
    previousId?: string,
    legacyThread?: LegacyThreadQueue,
  ): Promise<DeliveryRow[]> {
    // Older runs used the provider session ID. Keep their place in the same FIFO.
    if (previousId && previousId !== jobId) {
      this.db
        .prepare('UPDATE pending_inputs SET job_id = ? WHERE job_id = ?')
        .run(jobId, previousId)
    }
    if (legacyThread) {
      const { jobId: previous, teamId, channelId, threadTs } = legacyThread
      this.db
        .prepare(
          'UPDATE pending_inputs SET job_id = ? WHERE job_id = ? AND team_id = ? AND channel_id = ? AND thread_ts = ?',
        )
        .run(jobId, previous, teamId, channelId, threadTs)
    }
    this.dropAccepted(jobId)
    const rows = this.db
      .prepare('SELECT seq, text FROM pending_inputs WHERE job_id = ? ORDER BY seq')
      .all(jobId) as { seq: number; text: string }[]
    const run = (sql: string, seq: number) => this.db.prepare(sql).run(seq)
    return rows.map(({ seq, text }) => ({
      id: seq,
      text,
      inDoubt: async () => {
        const row = this.db.prepare('SELECT state FROM pending_deliveries WHERE seq = ?').get(seq)
        return (row as { state: string } | undefined)?.state === 'sending'
      },
      begin: async () => {
        run("INSERT OR REPLACE INTO pending_deliveries (seq, state) VALUES (?, 'sending')", seq)
      },
      release: async () => {
        run('DELETE FROM pending_deliveries WHERE seq = ?', seq)
      },
      accept: async () => {
        run("UPDATE pending_deliveries SET state = 'accepted' WHERE seq = ?", seq)
      },
      acknowledge: async () => {
        this.db.transaction(() => {
          run('DELETE FROM pending_inputs WHERE seq = ?', seq)
          run('DELETE FROM pending_deliveries WHERE seq = ?', seq)
        })()
      },
    }))
  }

  /** Rows the provider accepted whose deletion failed are done: never resend them. */
  private dropAccepted(jobId: string): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          `DELETE FROM pending_inputs WHERE job_id = ? AND seq IN
           (SELECT seq FROM pending_deliveries WHERE state = 'accepted')`,
        )
        .run(jobId)
      this.db
        .prepare('DELETE FROM pending_deliveries WHERE seq NOT IN (SELECT seq FROM pending_inputs)')
        .run()
    })()
  }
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
  async seedFromConfig({ channelId, allowlist, admins }: ChannelSeed): Promise<void> {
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

  async list(channelId: string): Promise<AllowlistEntry[]> {
    const rows = this.db
      .prepare(
        'SELECT slack_user_id, is_admin FROM allowlist WHERE channel_id = ? ORDER BY slack_user_id',
      )
      .all(channelId) as { slack_user_id: string; is_admin: number }[]
    return rows.map(row => ({ slackUserId: row.slack_user_id, isAdmin: row.is_admin === 1 }))
  }

  async add(channelId: string, slackUserId: string, grant: AllowlistGrant): Promise<void> {
    this.grant(channelId, slackUserId, grant)
  }

  private grant(channelId: string, slackUserId: string, grant: AllowlistGrant): void {
    const column = grant === 'admin' ? 'is_admin' : 'is_allowed'
    this.db
      .prepare(
        `INSERT INTO allowlist (channel_id, slack_user_id, ${column}) VALUES (?, ?, 1)
         ON CONFLICT(channel_id, slack_user_id) DO UPDATE SET ${column} = 1`,
      )
      .run(channelId, slackUserId)
  }

  async remove(channelId: string, slackUserId: string, grant: AllowlistGrant): Promise<void> {
    this.revoke(channelId, slackUserId, grant)
  }

  private revoke(channelId: string, slackUserId: string, grant: AllowlistGrant): void {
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

  async isAllowed(channelId: string, slackUserId: string): Promise<boolean> {
    return this.lookup(channelId, slackUserId) !== undefined
  }

  async isAdmin(channelId: string, slackUserId: string): Promise<boolean> {
    return this.lookup(channelId, slackUserId)?.is_admin === 1
  }

  /** Operator-level check for commands not scoped to a channel (e.g. `agent op`). */
  async isAdminAnywhere(slackUserId: string): Promise<boolean> {
    return (
      this.db
        .prepare('SELECT 1 FROM allowlist WHERE slack_user_id = ? AND is_admin = 1 LIMIT 1')
        .get(slackUserId) !== undefined
    )
  }

  /** The caller authenticates the operator. Check their current role in the write transaction. */
  async manageGrant(change: GrantChange): Promise<'applied' | 'admin-required'> {
    const { channelId, operatorId, targetId, action, grant } = change
    return this.db
      .transaction((): 'applied' | 'admin-required' => {
        if (this.lookup(channelId, operatorId)?.is_admin !== 1) return 'admin-required'
        if (action === 'add') this.grant(channelId, targetId, grant)
        else this.revoke(channelId, targetId, grant)
        return 'applied'
      })
      .immediate()
  }

  async changeGrantAsOrgAdmin(change: OrgGrantChange) {
    const { actorId, channelId, targetId, action, grant } = change
    return this.db
      .transaction((): 'applied' | 'org-admin-required' => {
        if (!isOrgAdmin(this.db, actorId)) return 'org-admin-required'
        if (action === 'add') this.grant(channelId, targetId, grant)
        else this.revoke(channelId, targetId, grant)
        return 'applied'
      })
      .immediate()
  }
}

interface QuestionRow {
  id: number
  team_id: string
  channel_id: string
  thread_ts: string
  job_id: string
  action: string
  prompt: string
  options: string
  allowed_answerers: string
  expires_at: number
  status: 'open' | 'closed'
  chosen_option: string | null
  message_ts: string | null
}

function toQuestion(r: QuestionRow): Question {
  return {
    id: r.id,
    teamId: r.team_id,
    channelId: r.channel_id,
    threadTs: r.thread_ts,
    jobId: r.job_id,
    action: r.action,
    prompt: r.prompt,
    options: JSON.parse(r.options) as string[],
    allowedAnswerers: JSON.parse(r.allowed_answerers) as string[],
    expiresAt: r.expires_at,
    status: r.status,
    ...(r.chosen_option !== null ? { chosenOption: r.chosen_option } : {}),
    ...(r.message_ts !== null ? { messageTs: r.message_ts } : {}),
  }
}

/** Persistent questions: every resolution reads the store, never in-memory state. */
export class SqliteQuestions implements QuestionStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  async raise(input: RaiseQuestion): Promise<Question> {
    return this.insert(input)
  }

  async raiseIfNoneOpen(input: RaiseQuestion): Promise<{ question: Question; created: boolean }> {
    return this.db
      .transaction(() => {
        const open = this.openRow(input.teamId, input.channelId, input.threadTs, input.action)
        return open
          ? { question: open, created: false }
          : { question: this.insert(input), created: true }
      })
      .immediate()
  }

  private insert(input: RaiseQuestion): Question {
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO questions (team_id, channel_id, thread_ts, job_id, action, prompt, options,
           allowed_answerers, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.teamId,
        input.channelId,
        input.threadTs,
        input.jobId,
        input.action,
        input.prompt,
        JSON.stringify(input.options),
        JSON.stringify(input.requesterId ? [input.requesterId] : []),
        input.expiresAt,
      )
    return this.row(Number(lastInsertRowid)) as Question
  }

  async find(id: number): Promise<Question | undefined> {
    return this.row(id)
  }

  private row(id: number): Question | undefined {
    const row = this.db.prepare('SELECT * FROM questions WHERE id = ?').get(id) as
      | QuestionRow
      | undefined
    return row && toQuestion(row)
  }

  /** The thread's still-answerable question for an action, if any. */
  async findOpen(
    teamId: string,
    channelId: string,
    threadTs: string,
    action: string,
  ): Promise<Question | undefined> {
    return this.openRow(teamId, channelId, threadTs, action)
  }

  private openRow(
    teamId: string,
    channelId: string,
    threadTs: string,
    action: string,
  ): Question | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM questions WHERE team_id = ? AND channel_id = ? AND thread_ts = ? AND action = ?
           AND status = 'open' AND expires_at > ? ORDER BY id DESC LIMIT 1`,
      )
      .get(teamId, channelId, threadTs, action, this.now()) as QuestionRow | undefined
    return row && toQuestion(row)
  }

  /** Withdraw a question nobody can answer (its message never posted). */
  async close(id: number): Promise<void> {
    this.db.prepare("UPDATE questions SET status = 'closed' WHERE id = ?").run(id)
  }

  async setMessageTs(id: number, messageTs: string): Promise<void> {
    this.db.prepare('UPDATE questions SET message_ts = ? WHERE id = ?').run(messageTs, id)
  }

  /**
   * Authorize, then close atomically (only while open and unexpired) or record a contribution.
   * Refused and expired clicks leave no trace; a retried click is a no-op.
   */
  async answer(id: number, click: Click, admins: readonly string[]): Promise<AnswerOutcome> {
    return this.db.transaction((): AnswerOutcome => {
      const q = this.row(id)
      if (!q || !q.options.includes(click.option)) return { kind: 'unknown' }
      if (!isAllowedAnswerer(q, click.actorId, admins)) return { kind: 'refused' }
      const seen = this.db
        .prepare('SELECT 1 FROM question_answers WHERE question_id = ? AND action_key = ?')
        .get(id, click.actionKey)
      if (seen) return { kind: 'duplicate' }
      const won =
        this.db
          .prepare(
            `UPDATE questions SET status = 'closed', chosen_option = ?, closed_by = ?
             WHERE id = ? AND status = 'open' AND expires_at > ?`,
          )
          .run(click.option, click.actorId, id, this.now()).changes === 1
      if (!won && q.status === 'open') return { kind: 'expired' }
      this.db
        .prepare(
          `INSERT INTO question_answers (question_id, actor_id, option, action_key, closing)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, click.actorId, click.option, click.actionKey, won ? 1 : 0)
      const question = this.row(id) as Question
      return won ? { kind: 'closed', question } : { kind: 'contribution', question }
    })()
  }
}

/** Owns its own table; applied idempotently so `:memory:` tests match production. */
export const PUBLISH_LEDGER_MIGRATION = `CREATE TABLE IF NOT EXISTS published_results (
   run_id TEXT PRIMARY KEY,
   published_at TEXT NOT NULL DEFAULT (datetime('now'))
 )`

/** Apply the ledger schema to an open database. */
export function runPublishLedgerMigration(db: Db): void {
  db.exec(PUBLISH_LEDGER_MIGRATION)
  db.exec(QUEUED_PARTICIPANTS_SCHEMA)
  db.exec(`CREATE TABLE IF NOT EXISTS pending_refinements (
    run_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
    last_input INTEGER NOT NULL, last_queued INTEGER NOT NULL)`)
  db.exec(`CREATE TABLE IF NOT EXISTS collaborative_refinements (
    team_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
    PRIMARY KEY (team_id, channel_id, thread_ts))`)
}

function readCollaborativeRefinements(db: Db): number {
  if (!tableColumns(db, 'collaborative_refinements').length) return 0
  return db.prepare('SELECT COUNT(*) FROM collaborative_refinements').pluck().get() as number
}

/** SQLite-backed post-once ledger. */
export class SqlitePublishLedger implements PublishLedger {
  constructor(private readonly db: Db) {}

  async has(runId: string): Promise<boolean> {
    const row = this.db
      .prepare(`SELECT 1 AS present FROM published_results WHERE run_id = ?`)
      .get(runId) as { present: number } | undefined
    return row !== undefined
  }

  async record(runId: string, refinement?: ThreadKey): Promise<void> {
    // The channel already accepted this post. Commit its receipt before any metric query.
    const row = this.db
      .prepare('INSERT OR IGNORE INTO published_results (run_id) VALUES (?)')
      .run(runId)
    if (!row.changes || !refinement) return
    try {
      this.db
        .prepare(
          `INSERT INTO pending_refinements
        (run_id, team_id, channel_id, thread_ts, last_input, last_queued)
        VALUES (@runId, @teamId, @channelId, @threadTs,
          (SELECT coalesce(max(id), 0) FROM inputs),
          (SELECT coalesce(max(rowid), 0) FROM queued_participants))`,
        )
        .run({ runId, ...refinement })
    } catch {
      // No safe participant boundary to replay. The publication still stands.
      return
    }
    await this.retryMeasurement(runId)
  }

  async retryMeasurement(runId: string): Promise<void> {
    try {
      this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO collaborative_refinements (team_id, channel_id, thread_ts)
          SELECT p.team_id, p.channel_id, p.thread_ts FROM pending_refinements p
          WHERE p.run_id = ? AND (
            SELECT COUNT(*) FROM (
              SELECT author_id FROM inputs
                WHERE team_id = p.team_id AND channel_id = p.channel_id AND thread_ts = p.thread_ts
                  AND id <= p.last_input AND author_id <> ''
              UNION SELECT author_id FROM queued_participants
                WHERE team_id = p.team_id AND channel_id = p.channel_id AND thread_ts = p.thread_ts
                  AND rowid <= p.last_queued AND author_id <> ''
            )
          ) > 1`,
          )
          .run(runId)
        this.db.prepare('DELETE FROM pending_refinements WHERE run_id = ?').run(runId)
      })()
    } catch {
      // Leave the snapshot pending for redelivery after the metric store recovers.
    }
  }
}

const THREAD_SETTINGS_SCHEMA = `CREATE TABLE IF NOT EXISTS thread_settings (
  team_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
  model TEXT, effort TEXT, connectors TEXT, repo TEXT, repo_locked INTEGER, locked_agent TEXT,
  PRIMARY KEY (team_id, channel_id, thread_ts))`

/** Patch field and its column. */
const THREAD_SETTINGS_COLUMNS = [
  ['model', 'model'],
  ['effort', 'effort'],
  ['connectors', 'connectors'],
  ['repo', 'repo'],
  ['environmentId', 'environment_id'],
] as const

function runThreadSettingsMigration(db: Db): void {
  db.exec(THREAD_SETTINGS_SCHEMA)
  const cols = db.prepare('PRAGMA table_info(thread_settings)').all() as { name: string }[]
  for (const added of [
    'connectors TEXT',
    'repo TEXT',
    'repo_locked INTEGER',
    'environment_id TEXT',
    'locked_agent TEXT',
  ])
    if (!cols.some(c => added.startsWith(`${c.name} `)))
      db.exec(`ALTER TABLE thread_settings ADD COLUMN ${added}`)
}

class SqliteThreadSettings implements ThreadSettingsStore {
  constructor(private readonly db: Db) {}

  async getThreadSettings(t: ThreadKey): Promise<ThreadSettings> {
    const row = this.db
      .prepare(
        'SELECT model, effort, connectors, repo, repo_locked, environment_id, locked_agent FROM thread_settings WHERE team_id = ? AND channel_id = ? AND thread_ts = ?',
      )
      .get(t.teamId, t.channelId, t.threadTs) as
      | {
          model: string | null
          effort: ThreadSettings['effort'] | null
          /** JSON array. */
          connectors: string | null
          repo: string | null
          repo_locked: number | null
          environment_id: string | null
          locked_agent: ThreadSettings['lockedAgent'] | null
        }
      | undefined
    if (!row) return {}
    return {
      ...(row.model !== null && { model: row.model }),
      ...(row.effort && { effort: row.effort }),
      ...(row.connectors !== null && { connectors: JSON.parse(row.connectors) as string[] }),
      ...(row.repo !== null && { repo: row.repo }),
      ...(row.repo_locked && { repoLocked: true as const }),
      ...(row.environment_id !== null && { environmentId: row.environment_id }),
      ...(row.locked_agent && { lockedAgent: row.locked_agent }),
    }
  }

  async setThreadSettings(
    t: ThreadKey,
    patch: Parameters<ThreadSettingsStore['setThreadSettings']>[1],
  ): Promise<boolean> {
    threadSettingsPatchSchema.parse(patch)
    const key = [t.teamId, t.channelId, t.threadTs]
    const row = { ...patch, connectors: patch.connectors && JSON.stringify(patch.connectors) }
    const thread = 'WHERE team_id = ? AND channel_id = ? AND thread_ts = ?'
    return this.db.transaction(() => {
      const lock = this.db
        .prepare(`SELECT repo_locked, locked_agent FROM thread_settings ${thread}`)
        .get(...key) as
        | { repo_locked: number | null; locked_agent: ThreadSettings['lockedAgent'] | null }
        | undefined
      if ('repo' in patch && lock?.repo_locked) return false
      if (lockedFields(lock?.locked_agent ?? undefined).some(f => f in patch)) return false
      this.db
        .prepare(
          'INSERT OR IGNORE INTO thread_settings (team_id, channel_id, thread_ts) VALUES (?, ?, ?)',
        )
        .run(...key)
      for (const [f, column] of THREAD_SETTINGS_COLUMNS)
        if (f in patch)
          this.db
            .prepare(`UPDATE thread_settings SET ${column} = ? ${thread}`)
            .run(row[f] ?? null, ...key)
      this.db
        .prepare(
          `DELETE FROM thread_settings ${thread} AND model IS NULL AND effort IS NULL AND connectors IS NULL AND repo IS NULL AND environment_id IS NULL`,
        )
        .run(...key)
      return true
    })()
  }

  async lockRepository(t: ThreadKey, repo: string): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO thread_settings (team_id, channel_id, thread_ts, repo, repo_locked) VALUES (?, ?, ?, ?, 1)
         ON CONFLICT(team_id, channel_id, thread_ts) DO UPDATE SET repo = excluded.repo, repo_locked = 1
         WHERE repo_locked IS NULL`,
      )
      .run(t.teamId, t.channelId, t.threadTs, repo)
  }

  async lockSandbox(
    t: ThreadKey,
    { agent, environmentId, model, effort }: SandboxLock,
  ): Promise<ThreadSettings> {
    const values = { ...t, agent, environmentId, model, effort: effort ?? null }
    const fixed = lockedFields(agent).includes('model')
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO thread_settings (team_id, channel_id, thread_ts)
           VALUES (@teamId, @channelId, @threadTs)`,
        )
        .run(values)
      this.db
        .prepare(
          `UPDATE thread_settings SET locked_agent = @agent, environment_id = @environmentId
           ${fixed ? ', model = @model, effort = @effort' : ''}
           WHERE team_id = @teamId AND channel_id = @channelId AND thread_ts = @threadTs
             AND locked_agent IS NULL`,
        )
        .run(values)
    })()
    return this.getThreadSettings(t)
  }
}

/** Queue depth: inputs registered but not yet processed. Read-only. */
function readQueueDepth(db: Db): Readable<number> {
  return readIfPresent(db, 'inputs', ['processed'], () => {
    const row = db.prepare('SELECT COUNT(*) AS n FROM inputs WHERE processed = 0').get() as {
      n: number
    }
    return row.n
  })
}

/** Claimed, unconfirmed, unclosed repository notices, oldest first. Read-only. */
function readUncertainNotices(db: Db): Readable<UncertainRepositoryNotice[]> {
  return readIfPresent(
    db,
    'inputs',
    ['repository_notice_claimed_at', 'repository_notice_confirmed', 'repository_notice_closed_at'],
    () =>
      db
        .prepare(
          `SELECT team_id AS teamId, channel_id AS channelId, thread_ts AS threadTs,
           event_id AS eventId, repository_notice_claimed_at AS claimedAt
         FROM inputs WHERE ${UNCERTAIN_NOTICE}
         ORDER BY repository_notice_claimed_at, event_id`,
        )
        .all() as UncertainRepositoryNotice[],
  )
}

/** Inputs that addressed the bot, without their text. Read-only. */
function readInputTraces(db: Db): Readable<InputTrace[]> {
  const columns = ['author_id', 'event_ts', 'state', 'consumed_at', 'revoked_at', 'passive']
  return readIfPresent(db, 'inputs', columns, () =>
    (
      db
        .prepare(
          `SELECT team_id, channel_id, event_id, thread_ts, author_id, event_ts, state, consumed_at
           FROM inputs WHERE revoked_at IS NULL AND passive = 0`,
        )
        .all() as (Omit<Row, 'text'> & { state: InputTrace['state']; consumed_at: string | null })[]
    ).map(r => ({
      teamId: r.team_id,
      channelId: r.channel_id,
      eventId: r.event_id,
      threadTs: r.thread_ts,
      ...(r.author_id === null ? {} : { authorId: r.author_id }),
      ...(r.event_ts === '' ? {} : { eventTs: r.event_ts }),
      state: r.state,
      ...(r.consumed_at === null ? {} : { consumedAt: isoUtc(r.consumed_at) }),
    })),
  )
}

/** Read-only collaboration reads; never migrates (safe on a read-only handle). */
export function collaborationReads(db: Db): CollaborationReads {
  return {
    queueDepth: async () => readQueueDepth(db),
    inputTraces: async () => readInputTraces(db),
    uncertainRepositoryNotices: async () => readUncertainNotices(db),
    collaborativeRefinements: async () => readCollaborativeRefinements(db),
  }
}

export const CONSOLE_IDENTITY_MIGRATION = `CREATE TABLE IF NOT EXISTS console_users (
   id TEXT PRIMARY KEY NOT NULL,
   email TEXT NOT NULL,
   name TEXT NOT NULL
 );
 CREATE TABLE IF NOT EXISTS console_sessions (
   token_hash TEXT PRIMARY KEY NOT NULL,
   user_id TEXT NOT NULL,
   expires_at INTEGER NOT NULL
 )`

export function runConsoleIdentityMigration(db: Db): void {
  db.exec(CONSOLE_IDENTITY_MIGRATION)
}

export class SqliteConsoleIdentity implements ConsoleIdentityStore {
  constructor(private readonly db: Db) {}

  async recordUser({ id, email, name }: ConsoleUser): Promise<void> {
    this.db
      .prepare(
        'INSERT INTO console_users (id, email, name) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
      )
      .run(id, email, name)
  }

  async createSession({ tokenHash, userId, expiresAt }: ConsoleSession): Promise<void> {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO console_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
      )
      .run(tokenHash, userId, expiresAt)
  }

  async findSessionUser(tokenHash: string, now: number): Promise<ConsoleUser | undefined> {
    return this.db
      .prepare(
        `SELECT u.id, u.email, u.name FROM console_sessions s
         JOIN console_users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?`,
      )
      .get(tokenHash, now) as ConsoleUser | undefined
  }

  async deleteSession(tokenHash: string): Promise<void> {
    this.db.prepare('DELETE FROM console_sessions WHERE token_hash = ?').run(tokenHash)
  }
}

export const IDENTITY_LINK_MIGRATION = `CREATE TABLE IF NOT EXISTS identity_links (
   team_id TEXT NOT NULL,
   user_id TEXT NOT NULL,
   generation INTEGER NOT NULL,
   account_id TEXT,
   account_email TEXT,
   PRIMARY KEY (team_id, user_id)
 );
 CREATE UNIQUE INDEX IF NOT EXISTS identity_links_account
   ON identity_links (team_id, account_id) WHERE account_id IS NOT NULL;
 CREATE TABLE IF NOT EXISTS identity_link_redemptions (
   token_id TEXT PRIMARY KEY NOT NULL,
   team_id TEXT NOT NULL,
   user_id TEXT NOT NULL,
   generation INTEGER NOT NULL,
   account_id TEXT,
   account_email TEXT,
   expires_at INTEGER NOT NULL,
   taken INTEGER NOT NULL DEFAULT 0
 )`

interface LinkRow {
  generation: number
  account_id: string | null
  account_email: string | null
}

export class SqliteIdentityLinks implements IdentityLinkStore {
  constructor(private readonly db: Db) {}

  private row({ teamId, userId }: ChatUser): LinkRow | undefined {
    return this.db
      .prepare(
        'SELECT generation, account_id, account_email FROM identity_links WHERE team_id = ? AND user_id = ?',
      )
      .get(teamId, userId) as LinkRow | undefined
  }

  async findByChatUser(user: ChatUser): Promise<ChatIdentity> {
    const r = this.row(user)
    return {
      generation: r?.generation ?? 0,
      ...(r?.account_id && { account: { id: r.account_id, email: r.account_email as string } }),
    }
  }

  async findByAccount(teamId: string, accountId: string): Promise<ChatUser | undefined> {
    const r = this.db
      .prepare('SELECT user_id FROM identity_links WHERE team_id = ? AND account_id = ?')
      .get(teamId, accountId) as { user_id: string } | undefined
    return r && { teamId, userId: r.user_id }
  }

  async listLinks(): Promise<IdentityLink[]> {
    const rows = this.db
      .prepare(
        `SELECT account_id, team_id, user_id FROM identity_links
         WHERE account_id IS NOT NULL ORDER BY team_id, account_id`,
      )
      .all() as { account_id: string; team_id: string; user_id: string }[]
    return rows.map(r => ({
      accountId: r.account_id,
      user: { teamId: r.team_id, userId: r.user_id },
    }))
  }

  async redeemToken({ tokenId, user, generation, account, expiresAt }: LinkAttempt, now: number) {
    if (expiresAt <= now) return false
    return (
      this.db
        .prepare(
          `INSERT INTO identity_link_redemptions
           (token_id, team_id, user_id, generation, account_id, account_email, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .run(tokenId, user.teamId, user.userId, generation, account.id, account.email, expiresAt)
        .changes === 1
    )
  }

  async takeRedeemed(tokenId: string, now: number): Promise<LinkAttempt | undefined> {
    return this.db.transaction(() => {
      const r = this.db
        .prepare(
          `SELECT team_id, user_id, generation, account_id, account_email, expires_at
           FROM identity_link_redemptions WHERE token_id = ? AND taken = 0 AND expires_at > ?`,
        )
        .get(tokenId, now) as
        | {
            team_id: string
            user_id: string
            generation: number
            account_id: string
            account_email: string
            expires_at: number
          }
        | undefined
      if (!r) return undefined
      this.db
        .prepare(
          'UPDATE identity_link_redemptions SET taken = 1, account_id = NULL, account_email = NULL WHERE token_id = ?',
        )
        .run(tokenId)
      return {
        tokenId,
        user: { teamId: r.team_id, userId: r.user_id },
        generation: r.generation,
        account: { id: r.account_id, email: r.account_email },
        expiresAt: r.expires_at,
      }
    })()
  }

  async link({ user, generation, account }: Pick<LinkAttempt, 'user' | 'generation' | 'account'>) {
    return this.db
      .transaction((): LinkOutcome => {
        const r = this.row(user)
        if ((r?.generation ?? 0) !== generation) return 'stale'
        if (r?.account_id) return 'chat-user-linked'
        if (
          this.db
            .prepare('SELECT 1 FROM identity_links WHERE team_id = ? AND account_id = ?')
            .get(user.teamId, account.id)
        )
          return 'account-linked'
        this.db
          .prepare(
            `INSERT INTO identity_links (team_id, user_id, generation, account_id, account_email)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (team_id, user_id) DO UPDATE SET account_id = excluded.account_id,
             account_email = excluded.account_email`,
          )
          .run(user.teamId, user.userId, generation, account.id, account.email)
        return 'linked'
      })
      .immediate()
  }

  async unlink(user: ChatUser, generation: number) {
    return this.db
      .transaction((): 'unlinked' | 'stale' => {
        const r = this.row(user)
        if (!r?.account_id || r.generation !== generation) return 'stale'
        this.db
          .prepare(
            `UPDATE identity_links SET generation = generation + 1, account_id = NULL, account_email = NULL
             WHERE team_id = ? AND user_id = ?`,
          )
          .run(user.teamId, user.userId)
        return 'unlinked'
      })
      .immediate()
  }
}

/** `org_admin_seed` holds one row once seeded: the seeded emails nobody has claimed yet. */
const ORG_ROLE_MIGRATION = `CREATE TABLE IF NOT EXISTS org_admins (account_id TEXT PRIMARY KEY NOT NULL);
 CREATE TABLE IF NOT EXISTS org_admin_seed (
   id INTEGER PRIMARY KEY CHECK (id = 1),
   emails TEXT NOT NULL
 )`

const isOrgAdmin = (db: Db, accountId: string): boolean =>
  db.prepare('SELECT 1 FROM org_admins WHERE account_id = ?').get(accountId) !== undefined

export class SqliteOrgRoles implements OrgRoleStore {
  constructor(private readonly db: Db) {}

  async listAccounts(): Promise<ConsoleUser[]> {
    return this.db
      .prepare('SELECT id, email, name FROM console_users ORDER BY id')
      .all() as ConsoleUser[]
  }

  private admins(): string[] {
    return this.db
      .prepare('SELECT account_id FROM org_admins ORDER BY account_id')
      .pluck()
      .all() as string[]
  }

  async isOrgAdmin(accountId: string): Promise<boolean> {
    return isOrgAdmin(this.db, accountId)
  }

  async listOrgAdmins(): Promise<string[]> {
    return this.admins()
  }

  private give(accountId: string): void {
    this.db
      .prepare('INSERT INTO org_admins (account_id) VALUES (?) ON CONFLICT DO NOTHING')
      .run(accountId)
  }

  async changeOrgAdmin({ actorId, targetId, action }: OrgAdminChange) {
    return this.db
      .transaction((): 'applied' | 'org-admin-required' | 'last-org-admin' => {
        if (!isOrgAdmin(this.db, actorId)) return 'org-admin-required'
        if (action === 'add') this.give(targetId)
        else {
          if (this.admins().every(id => id === targetId)) return 'last-org-admin'
          this.db.prepare('DELETE FROM org_admins WHERE account_id = ?').run(targetId)
        }
        return 'applied'
      })
      .immediate()
  }

  async seedOrgAdmins(emails: readonly string[]): Promise<void> {
    if (!emails.length) return
    this.db
      .prepare('INSERT INTO org_admin_seed (id, emails) VALUES (1, ?) ON CONFLICT DO NOTHING')
      .run(JSON.stringify(emails))
  }

  async claimSeed({ id, email }: GoogleAccount): Promise<void> {
    this.db
      .transaction(() => {
        const raw = this.db.prepare('SELECT emails FROM org_admin_seed').pluck().get()
        const emails = JSON.parse((raw as string | undefined) ?? '[]') as string[]
        const left = emails.filter(e => e !== email.toLowerCase())
        if (left.length === emails.length) return
        this.give(id)
        this.db.prepare('UPDATE org_admin_seed SET emails = ?').run(JSON.stringify(left))
      })
      .immediate()
  }
}

/** The collaboration ports over one database, with their tables applied. */
export function collaborationStore(db: Db): CollaborationStore {
  runAllowlistMigration(db)
  runPublishLedgerMigration(db)
  runThreadSettingsMigration(db)
  runConsoleIdentityMigration(db)
  db.exec(IDENTITY_LINK_MIGRATION)
  db.exec(ORG_ROLE_MIGRATION)
  return {
    inputs: new SqliteInputStore(db),
    pendingInputs: new SqlitePendingInputs(db),
    allowlist: new SqliteAllowlistStore(db),
    questions: new SqliteQuestions(db),
    publishLedger: new SqlitePublishLedger(db),
    consoleIdentity: new SqliteConsoleIdentity(db),
    identityLinks: new SqliteIdentityLinks(db),
    orgRoles: new SqliteOrgRoles(db),
    reads: collaborationReads(db),
    threadSettings: new SqliteThreadSettings(db),
  }
}

/** Narrow read-only identity/allowlist ports over an existing database, without migrations. */
export function memberIdentityReads(db: Db) {
  const allowlist = new SqliteAllowlistStore(db)
  const identity = new SqliteIdentityLinks(db)
  return {
    allowlist: { isAllowed: allowlist.isAllowed.bind(allowlist) },
    identityLinks: {
      findByChatUser: identity.findByChatUser.bind(identity),
      findByAccount: identity.findByAccount.bind(identity),
    },
  }
}
