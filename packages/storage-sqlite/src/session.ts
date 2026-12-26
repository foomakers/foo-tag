import {
  StorageError,
  type AdmissionStore,
  dayKey,
  monthCapReason,
  monthKey,
  providerMonthKey,
  subscriptionProviderId,
  withinLimits,
  worstCase,
  type BudgetCheck,
  type BudgetCheckRequest,
  type BudgetStore,
  type LedgerKeys,
  type LimitScope,
  type PilotStore,
  type PlacedBlock,
  type QueuedJob,
  type RefusalRow,
  type SessionReads,
  type SessionStore,
  type Tariff,
  type ThreadRun,
  type ThreadRunStore,
} from '@learnn/shared'
import type { Db } from './open.js'
import { readIfPresent, tableColumns } from './read.js'
import { assertMicro, budgetCaps, capQueries, capReports } from './session-caps.js'
import { runSessionMigrations } from './session-schema.js'

const busy = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY'

/** Driver lock contention surfaces as a transient `StorageError`; anything else is untouched. */
async function guarded<T>(write: () => T): Promise<T> {
  try {
    return write()
  } catch (error) {
    if (busy(error)) throw new StorageError('database is busy', { cause: error, transient: true })
    throw error
  }
}

/** A handoff write must never turn into replayable work: retry until the lock clears. */
async function untilFree<T>(write: () => T): Promise<T> {
  for (;;) {
    try {
      return write()
    } catch (error) {
      if (!busy(error)) throw error
      await new Promise(resolve => setTimeout(resolve, 250).unref())
    }
  }
}

const budgetQueries = (db: Db) => {
  const limits = (): Partial<Record<LimitScope, number>> =>
    Object.fromEntries(
      (
        db.prepare('SELECT scope, limit_micro FROM budget_limits').all() as {
          scope: LimitScope
          limit_micro: number
        }[]
      ).map(r => [r.scope, r.limit_micro]),
    )
  const sweep = (at: Date): number =>
    db
      .prepare(
        `UPDATE blocks SET cleared_at = ?
       WHERE type = 'budget' AND cleared_at IS NULL
         AND CASE WHEN substr(scope, 1, 6) = 'month:' THEN substr(day, 1, 7) < ? ELSE day < ? END`,
      )
      .run(at.toISOString(), monthKey(at), dayKey(at)).changes
  const spent = (keys: LedgerKeys) => {
    const get = db.prepare('SELECT spent_micro AS s FROM budget_ledger WHERE scope = ? AND key = ?')
    const of = (scope: LimitScope): number =>
      (get.get(scope, keys[scope]) as { s: number } | undefined)?.s ?? 0
    return { run: of('run'), job: of('job'), day: of('day') }
  }
  const tariff = (model: string, provider?: string): Tariff | undefined => {
    if (provider === subscriptionProviderId) {
      const activated = db
        .prepare('SELECT 1 FROM budget_subscription_tariffs WHERE provider = ? AND model = ?')
        .get(provider, model)
      return activated ? { inputMicroPerToken: 0, outputMicroPerToken: 0 } : undefined
    }
    const row = db
      .prepare(
        'SELECT input_micro_per_token AS i, output_micro_per_token AS o FROM budget_tariffs WHERE model = ?',
      )
      .get(model) as { i: number; o: number } | undefined
    return row && { inputMicroPerToken: row.i, outputMicroPerToken: row.o }
  }
  const blocks = (day: string) =>
    db
      .prepare(
        `SELECT scope, reason FROM blocks
       WHERE type = 'budget' AND cleared_at IS NULL
         AND CASE WHEN substr(scope, 1, 6) = 'month:' THEN substr(day, 1, 7) = ? ELSE day = ? END
       ORDER BY id`,
      )
      .all(day.slice(0, 7), day) as { scope: string; reason: string }[]
  return { limits, sweep, spent, tariff, blocks }
}

type Queries = ReturnType<typeof budgetQueries> & ReturnType<typeof capQueries>

const placer = (db: Db) => {
  /** Place (or reuse) the active `budget` block of `scope`. */
  const place = (
    scope: string,
    binding: PlacedBlock['binding'],
    reason: string,
    at: Date,
  ): PlacedBlock => {
    const active = db
      .prepare(`SELECT id FROM blocks WHERE type = 'budget' AND scope = ? AND cleared_at IS NULL`)
      .get(scope) as { id: number } | undefined
    if (active) return { id: active.id, binding, reason, fresh: false }
    const { lastInsertRowid } = db
      .prepare(`INSERT INTO blocks (type, scope, reason, day) VALUES ('budget', ?, ?, ?)`)
      .run(scope, reason, dayKey(at))
    return { id: Number(lastInsertRowid), binding, reason, fresh: true }
  }
  return place
}

const budgetConfig = (
  db: Db,
  { limits, tariff }: ReturnType<typeof budgetQueries>,
): Pick<BudgetStore, 'setLimit' | 'getLimits' | 'setTariff' | 'getTariff'> => ({
  setLimit: async (scope, limitMicro) => {
    assertMicro(limitMicro, 'limit')
    db.prepare(
      `INSERT INTO budget_limits (scope, limit_micro) VALUES (?, ?)
     ON CONFLICT(scope) DO UPDATE SET limit_micro = excluded.limit_micro`,
    ).run(scope, limitMicro)
  },
  getLimits: async () => limits(),
  setTariff: async (model, tariff: Tariff) => {
    assertMicro(tariff.inputMicroPerToken, 'input tariff')
    assertMicro(tariff.outputMicroPerToken, 'output tariff')
    db.prepare(
      `INSERT INTO budget_tariffs (model, input_micro_per_token, output_micro_per_token)
     VALUES (?, ?, ?)
     ON CONFLICT(model) DO UPDATE SET input_micro_per_token = excluded.input_micro_per_token,
       output_micro_per_token = excluded.output_micro_per_token`,
    ).run(model, tariff.inputMicroPerToken, tariff.outputMicroPerToken)
  },
  getTariff: async (model, provider) => tariff(model, provider),
})

/** The decision half of `checkBudget`; runs inside its transaction, after the sweep. */
const decide = (
  { limits, spent, tariff, cap, monthSpent }: Queries,
  place: ReturnType<typeof placer>,
  req: BudgetCheckRequest,
  at: Date,
): BudgetCheck => {
  if (req.promptTokens === null) {
    const reason = `no reliable input token limit for model ${req.model}`
    return { allowed: false, ...place(`run:${req.runId}`, 'input', reason, at) }
  }
  const { provider } = req
  if (provider === undefined) {
    const reason = `no provider for model ${req.model}`
    return { allowed: false, ...place(`model:${req.model}`, 'provider', reason, at) }
  }
  const worst = worstCase(tariff(req.model, provider), req.promptTokens, req.maxOutputTokens)
  if (provider === subscriptionProviderId && worst === 0) return { allowed: true, worstCase: 0 }
  const keys = { run: req.runId, job: req.jobId, day: dayKey(at) }
  const month = providerMonthKey(provider, at)
  const verdict = withinLimits(worst, spent(keys), limits(), {
    spent: monthSpent(monthKey(at), provider),
    cap: cap(provider),
  })
  if (verdict.ok && worst !== undefined) return { allowed: true, worstCase: worst }
  const binding = verdict.ok ? 'tariff' : verdict.binding
  if (binding === 'tariff') {
    const reason = `no price for model ${req.model}`
    return { allowed: false, ...place(`model:${req.model}`, binding, reason, at) }
  }
  if (binding === 'month')
    return { allowed: false, ...place(`month:${month}`, binding, monthCapReason(provider, at), at) }
  const reason = `${binding} budget limit would be exceeded`
  return { allowed: false, ...place(`${binding}:${keys[binding]}`, binding, reason, at) }
}

const budgetEnforcement = (
  db: Db,
  queries: Queries,
  place: ReturnType<typeof placer>,
): Pick<BudgetStore, 'sweepBlocks' | 'spent' | 'checkBudget' | 'managedBlock'> => {
  const { limits, sweep, spent, cap } = queries
  return {
    sweepBlocks: async at => sweep(at),
    spent: async (keys: LedgerKeys) => spent(keys),
    checkBudget: async (req, at) =>
      db.transaction(() => {
        sweep(at)
        return decide(queries, place, req, at)
      })(),
    managedBlock: async (runId, provider, at) =>
      db.transaction((): PlacedBlock | undefined => {
        sweep(at)
        const configured = limits()
        const binding = (['day', 'job', 'run'] as const).find(s => configured[s] !== undefined)
        if (binding)
          return place(
            `run:${runId}`,
            binding,
            `Managed Agents cannot enforce the ${binding} budget limit`,
            at,
          )
        if (cap(provider) === undefined) return undefined
        return place(
          `run:${runId}`,
          'month',
          `Managed Agents cannot enforce the monthly cap for provider ${provider}`,
          at,
        )
      })(),
  }
}

const budgetViews = (
  db: Db,
  { limits, blocks }: ReturnType<typeof budgetQueries>,
): Pick<BudgetStore, 'activeBlocks' | 'lastRunKey' | 'ledger'> => ({
  activeBlocks: async day => blocks(day),
  lastRunKey: async prefix =>
    db
      .prepare(
        `SELECT key FROM budget_ledger WHERE scope = 'run' AND instr(key, ?) = 1
       ORDER BY rowid DESC LIMIT 1`,
      )
      .pluck()
      .get(prefix) as string | undefined,
  ledger: async day =>
    readIfPresent(db, 'budget_ledger', ['scope', 'key', 'spent_micro'], () => ({
      usage: db
        .prepare(
          `SELECT scope, key, spent_micro AS used FROM budget_ledger
         WHERE scope != 'day' OR key = ? ORDER BY scope DESC, key`,
        )
        .all(day) as { scope: LimitScope; key: string; used: number }[],
      limits: limits(),
      blocks: blocks(day),
    })),
})

const budget = (db: Db): BudgetStore => {
  const queries = { ...budgetQueries(db), ...capQueries(db) }
  return {
    ...budgetConfig(db, queries),
    ...budgetEnforcement(db, queries, placer(db)),
    ...budgetCaps(db),
    ...capReports(db, queries),
    ...budgetViews(db, queries),
  }
}

const refusalInsert = (db: Db, r: RefusalRow): void => {
  db.prepare(
    'INSERT INTO job_refusals (job_ref, channel_id, thread_ts, text) VALUES (?, ?, ?, ?)',
  ).run(r.ref, r.channelId, r.threadTs, r.text)
}

const queue = (db: Db) => ({
  isOpen: () => db.open,
  enqueue: (ref: string, payloadJson: string) =>
    guarded(() => {
      const { lastInsertRowid } = db
        .prepare('INSERT INTO queued_jobs (job_ref, payload) VALUES (?, ?)')
        .run(ref, payloadJson)
      const seq = Number(lastInsertRowid)
      const position = (
        db.prepare('SELECT COUNT(*) AS n FROM queued_jobs WHERE seq <= ?').get(seq) as {
          n: number
        }
      ).n
      return { seq, position }
    }),
  queueHead: () =>
    guarded((): QueuedJob | undefined => {
      // Taking the write lock makes a busy writer surface here, before any start.
      const row = db
        .transaction(
          () =>
            db
              .prepare('SELECT seq, job_ref, payload FROM queued_jobs ORDER BY seq LIMIT 1')
              .get() as { seq: number; job_ref: string; payload: string } | undefined,
        )
        .immediate()
      return row && { seq: row.seq, ref: row.job_ref, payloadJson: row.payload }
    }),
  queuedRefs: () =>
    guarded(() =>
      (
        db.prepare('SELECT job_ref FROM queued_jobs ORDER BY seq').all() as { job_ref: string }[]
      ).map(r => r.job_ref),
    ),
  queuedCount: () =>
    guarded(() => (db.prepare('SELECT COUNT(*) AS n FROM queued_jobs').get() as { n: number }).n),
  cancel: (ref: string) =>
    guarded(() => db.prepare('DELETE FROM queued_jobs WHERE job_ref = ?').run(ref).changes > 0),
})

const handoffs = (db: Db) => ({
  handoff: (seq: number, { deferred, refusal }: Parameters<AdmissionStore['handoff']>[1]) =>
    guarded(() =>
      db
        .transaction(() => {
          const row = db.prepare('SELECT 1 FROM queued_jobs WHERE seq = ?').get(seq)
          if (!row) return false
          if (refusal) refusalInsert(db, refusal)
          if (deferred) {
            db.prepare(
              `INSERT INTO starting_jobs (seq, job_ref, payload, enqueued_at)
            SELECT seq, job_ref, payload, enqueued_at FROM queued_jobs WHERE seq = ?`,
            ).run(seq)
          }
          db.prepare('DELETE FROM queued_jobs WHERE seq = ?').run(seq)
          return true
        })
        .immediate(),
    ),
  markOpening: (seq: number, refusal?: RefusalRow) =>
    untilFree(() =>
      db
        .transaction((): 'opened' | 'refused' | 'gone' => {
          const row = db
            .prepare('DELETE FROM starting_jobs WHERE seq = ? RETURNING job_ref, payload')
            .get(seq) as { job_ref: string; payload: string } | undefined
          if (!row) return 'gone'
          if (refusal) {
            refusalInsert(db, refusal)
            return 'refused'
          }
          db.prepare('INSERT INTO unconfirmed_starts (job_ref, payload) VALUES (?, ?)').run(
            row.job_ref,
            row.payload,
          )
          return 'opened'
        })
        .immediate(),
    ),
  acknowledge: async (ref: string) => {
    await untilFree(() => db.prepare('DELETE FROM unconfirmed_starts WHERE job_ref = ?').run(ref))
  },
})

const recovery = (db: Db) => ({
  unconfirmedStarts: () =>
    guarded(() =>
      (db.prepare('SELECT job_ref FROM unconfirmed_starts').all() as { job_ref: string }[]).map(
        r => r.job_ref,
      ),
    ),
  restoreStarting: () =>
    guarded(() => {
      // One scheduler owns this database. An interrupted handoff keeps its original seq.
      db.transaction(() => {
        db.exec(`INSERT INTO queued_jobs (seq, job_ref, payload, enqueued_at)
        SELECT seq, job_ref, payload, enqueued_at FROM starting_jobs`)
        db.exec('DELETE FROM starting_jobs')
      }).immediate()
    }),
  setActiveSkills: (active: number) =>
    guarded(() => {
      db.prepare('INSERT OR REPLACE INTO admission_status (id, active_skills) VALUES (1, ?)').run(
        active,
      )
    }),
  listRefusals: async () =>
    (
      db
        .prepare(
          'SELECT job_ref, channel_id AS channelId, thread_ts AS threadTs, text FROM job_refusals',
        )
        .all() as (Omit<RefusalRow, 'ref'> & { job_ref: string })[]
    ).map(({ job_ref, ...rest }) => ({ ref: job_ref, ...rest })),
  deleteRefusal: async (ref: string) => {
    db.prepare('DELETE FROM job_refusals WHERE job_ref = ?').run(ref)
  },
})

const admission = (db: Db): AdmissionStore => ({
  ...queue(db),
  ...handoffs(db),
  ...recovery(db),
})

const pilot = (db: Db): PilotStore => {
  const count = (table: string, key: string): number =>
    tableColumns(db, table).length
      ? (db.prepare(`SELECT COUNT(${key}) FROM ${table}`).pluck().get() as number)
      : 0
  return {
    completeJob: async jobId => {
      db.prepare('INSERT OR IGNORE INTO pilot_jobs (job_id) VALUES (?)').run(jobId)
    },
    useSkill: async (repo, skill) => {
      db.prepare('INSERT OR IGNORE INTO pilot_skills (repo, skill) VALUES (?, ?)').run(repo, skill)
    },
    mention: async eventId => {
      db.prepare('INSERT OR IGNORE INTO pilot_mentions (event_id) VALUES (?)').run(eventId)
    },
    answered: async eventId => {
      db.prepare(
        'INSERT OR IGNORE INTO pilot_answers (event_id) SELECT event_id FROM pilot_mentions WHERE event_id = ?',
      ).run(eventId)
    },
    pilotCounts: async () => ({
      jobs: count('pilot_jobs', 'job_id'),
      skills: count('pilot_skills', 'skill'),
      answers: count('pilot_answers', 'event_id'),
      mentions: count('pilot_mentions', 'event_id'),
    }),
    captureTiming: async (correlation, kind, startedMs, observedMs) => {
      db.prepare(
        `INSERT INTO session_timings (correlation, kind, started_ms, observed_ms)
          VALUES (?, ?, ?, ?) ON CONFLICT(correlation, kind) DO NOTHING`,
      ).run(correlation, kind, startedMs, observedMs)
    },
    timings: async () =>
      tableColumns(db, 'session_timings').length
        ? (db.prepare('SELECT kind, observed_ms - started_ms AS ms FROM session_timings').all() as {
            kind: 'reaction' | 'progress' | 'ready'
            ms: number
          }[])
        : [],
  }
}

const threadRuns = (db: Db): ThreadRunStore => ({
  putThreadRun: run =>
    guarded(() => {
      db.prepare(
        `INSERT OR REPLACE INTO thread_runs (id, team_id, channel_id, thread_ts, state, at)
         VALUES (@id, @teamId, @channelId, @threadTs, @state, @at)`,
      ).run(run)
    }),
  endThreadRun: id =>
    guarded(() => {
      db.prepare('DELETE FROM thread_runs WHERE id = ?').run(id)
    }),
  threadRuns: async () =>
    readIfPresent(
      db,
      'thread_runs',
      ['id'],
      () =>
        db
          .prepare(
            `SELECT id, team_id AS teamId, channel_id AS channelId, thread_ts AS threadTs, state, at
             FROM thread_runs ORDER BY id`,
          )
          .all() as ThreadRun[],
    ),
})

const reads = (db: Db): SessionReads => ({
  runCounts: async () =>
    readIfPresent(db, 'runs', ['status'], () => {
      const count = (status: string): number =>
        (
          db.prepare('SELECT COUNT(*) AS n FROM runs WHERE status = ?').get(status) as {
            n: number
          }
        ).n
      return { active: count('running'), blocked: count('blocked') }
    }),
  budgetConsumption: async () =>
    readIfPresent(db, 'runs', ['cost_usd'], () => {
      const row = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs').get() as {
        total: number
      }
      return row.total
    }),
  activeSkillRuns: async () =>
    readIfPresent(db, 'admission_status', ['active_skills'], () => {
      const row = db.prepare('SELECT active_skills FROM admission_status WHERE id = 1').get() as
        | { active_skills: number }
        | undefined
      return row?.active_skills ?? 0
    }),
  queuedJobs: async includeStarting =>
    readIfPresent(db, 'queued_jobs', ['seq'], () => {
      const sql = includeStarting
        ? 'SELECT (SELECT COUNT(*) FROM queued_jobs) + (SELECT COUNT(*) FROM starting_jobs) AS n'
        : 'SELECT COUNT(*) AS n FROM queued_jobs'
      return (db.prepare(sql).get() as { n: number }).n
    }),
})

/** SQLite implementation of the session ports. Creates its tables on a writable handle. */
export function sessionStore(db: Db): SessionStore {
  runSessionMigrations(db)
  return { ...budget(db), ...admission(db), ...pilot(db), ...threadRuns(db), ...reads(db) }
}
