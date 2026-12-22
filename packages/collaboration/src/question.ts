import { type Db } from '@learnn/storage-sqlite'

export interface RaiseQuestion {
  teamId: string
  channelId: string
  threadTs: string
  jobId: string
  action: string
  prompt: string
  options: string[]
  /** Slack user id of the triggering user; absent for a system-raised question. */
  requesterId?: string
  /** Epoch ms. */
  expiresAt: number
}

export interface Question {
  id: number
  teamId: string
  channelId: string
  threadTs: string
  jobId: string
  action: string
  prompt: string
  options: string[]
  allowedAnswerers: string[]
  expiresAt: number
  status: 'open' | 'closed'
  chosenOption?: string
  messageTs?: string
}

export interface Click {
  actorId: string
  option: string
  /** Idempotency key of one Slack interaction. */
  actionKey: string
}

export type AnswerOutcome =
  | { kind: 'unknown' }
  | { kind: 'refused' }
  | { kind: 'expired' }
  | { kind: 'duplicate' }
  | { kind: 'closed'; question: Question }
  | { kind: 'contribution'; question: Question }

/** Requester ∪ channel admins, by Slack user id only. */
export function isAllowedAnswerer(
  question: Pick<Question, 'allowedAnswerers'>,
  actorId: string,
  admins: readonly string[],
): boolean {
  return actorId !== '' && (question.allowedAnswerers.includes(actorId) || admins.includes(actorId))
}

interface Row {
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

function toQuestion(r: Row): Question {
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
export class SqliteQuestions {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  raise(input: RaiseQuestion): Question {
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
    return this.find(Number(lastInsertRowid)) as Question
  }

  find(id: number): Question | undefined {
    const row = this.db.prepare('SELECT * FROM questions WHERE id = ?').get(id) as Row | undefined
    return row && toQuestion(row)
  }

  /** The thread's still-answerable question for an action, if any. */
  findOpen(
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
      .get(teamId, channelId, threadTs, action, this.now()) as Row | undefined
    return row && toQuestion(row)
  }

  /** Withdraw a question nobody can answer (its message never posted). */
  close(id: number): void {
    this.db.prepare("UPDATE questions SET status = 'closed' WHERE id = ?").run(id)
  }

  setMessageTs(id: number, messageTs: string): void {
    this.db.prepare('UPDATE questions SET message_ts = ? WHERE id = ?').run(messageTs, id)
  }

  /**
   * Authorize, then close atomically (only while open and unexpired) or record a contribution.
   * Refused and expired clicks leave no trace; a retried click is a no-op.
   */
  answer(id: number, click: Click, admins: readonly string[]): AnswerOutcome {
    return this.db.transaction((): AnswerOutcome => {
      const q = this.find(id)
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
      const question = this.find(id) as Question
      return won ? { kind: 'closed', question } : { kind: 'contribution', question }
    })()
  }
}
