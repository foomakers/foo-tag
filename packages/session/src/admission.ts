import { statfsSync } from 'node:fs'
import { freemem } from 'node:os'
import type { RunKind, RunTracker } from '@learnn/execution'
import { createLogger, type Db, type Logger } from '@learnn/shared'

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

export interface AdmissionDeps<P> {
  readonly db: Db
  readonly tracker: RunTracker
  readonly limits: { readonly minDiskBytes: number; readonly minMemoryBytes: number }
  readonly resources: () => Resources
  /** Run a job to completion; `fromQueue` is true when it waited and was just admitted. */
  readonly start: (job: { ref: string; payload: P }, fromQueue: boolean) => Promise<void>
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

  constructor(private readonly deps: AdmissionDeps<P>) {
    this.cap = deps.cap ?? SKILL_RUN_CAP
    const gauge = deps.db.prepare(
      'INSERT OR REPLACE INTO admission_status (id, active_skills) VALUES (1, ?)',
    )
    deps.tracker.onSkillCount(active => gauge.run(active))
  }

  submit(job: AdmissionJob<P>): AdmissionOutcome {
    const { resources, limits } = this.deps
    const free = resources()
    if (free.freeDiskBytes < limits.minDiskBytes || free.freeMemoryBytes < limits.minMemoryBytes) {
      return { kind: 'refused' }
    }
    if (job.kind === 'coordinator' || (this.queuedCount() === 0 && this.hasSlot())) {
      return { kind: 'started', done: this.launch(job, false, this.deps.tracker.begin(job.kind)) }
    }
    const { lastInsertRowid } = this.deps.db
      .prepare('INSERT INTO queued_jobs (job_ref, payload) VALUES (?, ?)')
      .run(job.ref, JSON.stringify(job.payload))
    return { kind: 'queued', position: this.positionOf(Number(lastInsertRowid)) }
  }

  /** Admit queued heads while slots are free (after a run ends, and on startup to restore the queue). */
  drain(): void {
    while (this.hasSlot()) {
      const head = this.deps.db.transaction(() => {
        const row = this.deps.db
          .prepare('SELECT seq, job_ref, payload FROM queued_jobs ORDER BY seq LIMIT 1')
          .get() as { seq: number; job_ref: string; payload: string } | undefined
        if (!row) return
        const job = { ref: row.job_ref, payload: JSON.parse(row.payload) as P }
        this.deps.db.prepare('DELETE FROM queued_jobs WHERE seq = ?').run(row.seq)
        return { job, release: this.deps.tracker.begin('skill') }
      })()
      if (!head) return
      const { job, release } = head
      this.launch(job, true, release).catch((err: unknown) => {
        const logger = this.deps.logger ?? createLogger()
        logger.error({ jobRef: job.ref, err }, 'queued skill job failed')
      })
    }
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
    return this.deps.tracker.counts().skill < this.cap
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
    fromQueue: boolean,
    release: () => void,
  ): Promise<void> {
    const start = async () => this.deps.start(job, fromQueue)
    return start().finally(() => {
      release()
      this.drain()
    })
  }
}
