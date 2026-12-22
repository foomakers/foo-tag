import { statfsSync } from 'node:fs'
import { freemem } from 'node:os'
import type { RunKind, RunTracker } from '@learnn/execution'
import { createLogger, type Logger } from '@learnn/shared'
import { type Db } from '@learnn/storage-sqlite'

/** At most this many concurrent skill runs; the coordinator run has its own budget. */
export const SKILL_RUN_CAP = 4

export interface AdmissionJob<P> {
  /** Unique job reference (the queue's identity for cancel/restore). */
  readonly ref: string
  readonly kind: RunKind
  /** JSON-serializable: persisted while the job waits, restored after a restart. */
  readonly payload: P
}

export type AdmissionOutcome =
  | { readonly kind: 'started'; readonly done: Promise<void> }
  | { readonly kind: 'queued'; readonly position: number }
  | { readonly kind: 'refused' }

export interface Resources {
  readonly freeDiskBytes: number
  readonly freeMemoryBytes: number
}

interface QueueClaim {
  readonly committed: Promise<boolean>
  /** Wait for the handoff to commit and durably exclude this attempt from replay. */
  deferStart(): Promise<boolean>
  acknowledge(): Promise<void>
}

function busy(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY'
}

async function retryBusy<T>(write: () => T): Promise<T> {
  for (;;) {
    try {
      return write()
    } catch (error) {
      if (!busy(error)) throw error
      await new Promise(resolve => setTimeout(resolve, 250).unref())
    }
  }
}

// A crash during open or a locked acknowledgment must never turn this attempt
// back into queued work. Move it out of the replayable set before calling out.
async function markOpening(
  db: Db,
  seq: number,
  check: () => (() => void) | undefined,
): Promise<boolean> {
  const move = db.transaction(() => {
    const row = db
      .prepare('DELETE FROM starting_jobs WHERE seq = ? RETURNING job_ref, payload')
      .get(seq) as { job_ref: string; payload: string } | undefined
    if (!row) return false
    const notify = check()
    if (notify) return notify
    db.prepare('INSERT INTO unconfirmed_starts (job_ref, payload) VALUES (?, ?)').run(
      row.job_ref,
      row.payload,
    )
    return true
  })
  const result = await retryBusy(move.immediate)
  if (typeof result === 'boolean') return result
  result()
  return false
}

export interface AdmissionDeps<P> {
  readonly db: Db
  readonly tracker: RunTracker
  readonly limits: { readonly minDiskBytes: number; readonly minMemoryBytes: number }
  readonly resources: () => Resources
  /** Synchronous acceptance by default. Defer asynchronous starts before the first await. */
  readonly start: (
    job: { ref: string; payload: P; finish?: () => Promise<void> },
    fromQueue: boolean,
    claim?: QueueClaim,
  ) => Promise<void>
  /** Report a capacity refusal to a caller that already received a queue position. */
  readonly onRefused?: (payload: P) => Promise<void>
  /** Persist any refusal in the dequeue transaction. Deliver only after commit. */
  readonly recordRefusal?: (
    job: { ref: string; payload: P },
    atCapacity: boolean,
  ) => (() => void) | undefined
  readonly logger?: Logger
  readonly cap?: number
}

/** Free disk (of `path`) and free memory of this host. */
export function hostResources(path: string): () => Resources {
  return () => {
    const fs = statfsSync(path)
    return { freeDiskBytes: fs.bavail * fs.bsize, freeMemoryBytes: freemem() }
  }
}

/**
 * Admission control: start now, wait in a durable FIFO, or refuse visibly.
 * Every decision is synchronous on the single SQLite connection and the run
 * slot is taken before any await, so concurrent submissions never exceed the cap.
 */
export class Admission<P> {
  private readonly cap: number
  private retry: NodeJS.Timeout | undefined

  constructor(private readonly deps: AdmissionDeps<P>) {
    this.cap = deps.cap ?? SKILL_RUN_CAP
    for (const row of deps.db.prepare('SELECT job_ref FROM unconfirmed_starts').all()) {
      deps.logger?.warn(row, 'unconfirmed sandbox start requires reconciliation')
    }
    // One scheduler owns this database. An interrupted handoff keeps its original seq.
    deps.db
      .transaction(() => {
        deps.db.exec(`INSERT INTO queued_jobs (seq, job_ref, payload, enqueued_at)
        SELECT seq, job_ref, payload, enqueued_at FROM starting_jobs`)
        deps.db.exec('DELETE FROM starting_jobs')
      })
      .immediate()
    deps.tracker.onConversationFreed(() => {
      if (!this.retry) this.drain()
    })
    const gauge = deps.db.prepare(
      'INSERT OR REPLACE INTO admission_status (id, active_skills) VALUES (1, ?)',
    )
    deps.tracker.onSkillCount(
      active => {
        if (!this.retry) gauge.run(active)
      },
      error => this.retryDrain(error),
    )
  }

  submit(job: AdmissionJob<P>): AdmissionOutcome {
    if (!this.hasResources()) return { kind: 'refused' }
    if (job.kind === 'coordinator') {
      const done = this.deps.tracker.runCoordinator(() => this.deps.start(job, false))
      return { kind: 'started', done }
    }
    if (this.queuedCount() === 0 && this.hasSlot()) {
      return { kind: 'started', done: this.launch(job, this.deps.tracker.begin(job.kind)) }
    }
    const { lastInsertRowid } = this.deps.db
      .prepare('INSERT INTO queued_jobs (job_ref, payload) VALUES (?, ?)')
      .run(job.ref, JSON.stringify(job.payload))
    return { kind: 'queued', position: this.positionOf(Number(lastInsertRowid)) }
  }

  /** Admit queued heads while slots are free (after a run ends, and on startup to restore the queue). */
  drain(): void {
    if (this.retry) {
      clearTimeout(this.retry)
      this.retry = undefined
      this.deps.tracker.syncSkillCount()
    }
    try {
      while (this.hasSlot()) {
        if (!this.handoff()) return
      }
    } catch (error) {
      if (!busy(error)) throw error
      this.retryDrain(error)
    }
  }

  /** Coalesce failed status writes and blocked dequeues, even if no more jobs finish. */
  private retryDrain(error: unknown): void {
    if (this.retry) return
    this.deps.logger?.warn({ err: error }, 'retrying admission status and queue')
    this.retry = setTimeout(() => {
      if (this.deps.db.open) this.drain()
    }, 250).unref()
  }

  private handoff(): boolean {
    const { db, tracker, recordRefusal } = this.deps
    let committed = false
    committed = db
      .transaction(() => {
        const row = db
          .prepare('SELECT seq, job_ref, payload FROM queued_jobs ORDER BY seq LIMIT 1')
          .get() as { seq: number; job_ref: string; payload: string } | undefined
        if (!row) return false
        const job = { ref: row.job_ref, payload: JSON.parse(row.payload) as P }
        // SQLite finishes synchronously. A throw (including COMMIT failure)
        // leaves committed false when the executor resumes on the next turn.
        const ready = Promise.resolve().then(() => committed)
        let deferred = false
        const claim = {
          committed: ready,
          async deferStart() {
            deferred = true
            return (await ready) && markOpening(db, row.seq, () => recordRefusal?.(job, false))
          },
          async acknowledge() {
            if (!deferred) return
            await retryBusy(() =>
              db.prepare('DELETE FROM unconfirmed_starts WHERE job_ref = ?').run(job.ref),
            )
            deferred = false
          },
        }
        const done = this.hasResources()
          ? this.launch(job, tracker.begin('skill'), claim)
          : this.refuse(job, ready)
        done.catch((err: unknown) => {
          const logger = this.deps.logger ?? createLogger()
          logger.error({ jobRef: job.ref, err }, 'queued skill job failed')
        })
        if (deferred) {
          db.prepare(
            `INSERT INTO starting_jobs (seq, job_ref, payload, enqueued_at)
            SELECT seq, job_ref, payload, enqueued_at FROM queued_jobs WHERE seq = ?`,
          ).run(row.seq)
        }
        db.prepare('DELETE FROM queued_jobs WHERE seq = ?').run(row.seq)
        return true
      })
      .immediate()
    return committed
  }

  /** Remove a not-yet-started job; successors move up. */
  cancel(ref: string): boolean {
    return this.deps.db.prepare('DELETE FROM queued_jobs WHERE job_ref = ?').run(ref).changes > 0
  }

  /** Queue order (FIFO) of waiting job refs. */
  queuedRefs(): string[] {
    return (
      this.deps.db.prepare('SELECT job_ref FROM queued_jobs ORDER BY seq').all() as {
        job_ref: string
      }[]
    ).map(r => r.job_ref)
  }

  queuedCount(): number {
    return (this.deps.db.prepare('SELECT COUNT(*) AS n FROM queued_jobs').get() as { n: number }).n
  }

  private hasSlot(): boolean {
    return this.deps.tracker.sandboxes() < this.cap
  }

  private hasResources(): boolean {
    const { resources, limits } = this.deps
    const free = resources()
    return (
      free.freeDiskBytes >= limits.minDiskBytes && free.freeMemoryBytes >= limits.minMemoryBytes
    )
  }

  private refuse(job: { ref: string; payload: P }, committed: Promise<boolean>): Promise<void> {
    const notify = this.deps.recordRefusal?.(job, true)
    return committed.then(ok => {
      if (!ok) return
      if (notify) return notify()
      if (this.deps.onRefused) return this.deps.onRefused(job.payload)
      const logger = this.deps.logger ?? createLogger()
      logger.warn({ jobRef: job.ref }, 'queued job refused at capacity')
    })
  }

  private positionOf(seq: number): number {
    return (
      this.deps.db.prepare('SELECT COUNT(*) AS n FROM queued_jobs WHERE seq <= ?').get(seq) as {
        n: number
      }
    ).n
  }

  private launch(
    job: { ref: string; payload: P },
    release: () => void,
    claim?: QueueClaim,
  ): Promise<void> {
    // The executor can release its slot while the caller still awaits a thread reply.
    let finished = false
    const finish = async () => {
      if (finished) return
      finished = true
      release()
      if ((!claim || (await claim.committed)) && !this.retry) this.drain()
    }
    const start = async () => this.deps.start({ ...job, finish }, claim !== undefined, claim)
    return start().finally(finish)
  }
}
