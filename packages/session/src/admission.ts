import { statfsSync } from 'node:fs'
import { freemem } from 'node:os'
import type { RunKind, RunTracker } from '@learnn/execution'
import {
  createLogger,
  StorageError,
  type AdmissionStore,
  type Logger,
  type RefusalRow,
} from '@learnn/shared'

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

/** Lock contention the adapter reports as transient: retry later, never lose the job. */
function busy(error: unknown): boolean {
  return error instanceof StorageError && error.transient
}

/** A refusal row persisted with the dequeue; `notify` delivers it after the write commits. */
export interface Refusal {
  readonly row: RefusalRow
  readonly notify: () => void
}

export interface AdmissionDeps<P> {
  readonly store: AdmissionStore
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
  /** The refusal row is persisted with the dequeue. Deliver (`notify`) only after it commits. */
  readonly recordRefusal?: (
    job: { ref: string; payload: P },
    atCapacity: boolean,
  ) => Promise<Refusal | undefined>
  /** Called once a job waits in the queue, before any handoff of it can start. */
  readonly onQueued?: (job: { ref: string; payload: P }) => void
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
 * Decisions are serialized in this process (one scheduler owns the store) and the run
 * slot is taken right after the last await of a decision, so concurrent submissions
 * never exceed the cap.
 */
export class Admission<P> {
  private readonly cap: number
  private retry: NodeJS.Timeout | undefined
  /** A started job whose dequeue failed: retried before any new head, never started twice. */
  private undequeued: { seq: number } | undefined
  private tail: Promise<unknown> = Promise.resolve()
  /** Settles once the stored queue is restored; every decision waits for it. */
  readonly ready: Promise<void>

  constructor(private readonly deps: AdmissionDeps<P>) {
    this.cap = deps.cap ?? SKILL_RUN_CAP
    this.ready = this.restore()
    this.ready.catch(() => undefined)
    deps.tracker.onConversationFreed(() => {
      if (!this.retry) this.drainLogged()
    })
    deps.tracker.onSkillCount(
      active => {
        if (!this.retry) void deps.store.setActiveSkills(active).catch(e => this.retryDrain(e))
      },
      error => this.retryDrain(error),
    )
  }

  private async restore(): Promise<void> {
    const { store, logger } = this.deps
    for (const jobRef of await store.unconfirmedStarts()) {
      logger?.warn({ job_ref: jobRef }, 'unconfirmed sandbox start requires reconciliation')
    }
    await store.restoreStarting()
  }

  /** One decision at a time: the single scheduler never interleaves two of them. */
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(() => this.ready).then(run)
    this.tail = result.catch(() => undefined)
    return result
  }

  private drainLogged(): void {
    this.drain().catch((err: unknown) => {
      const logger = this.deps.logger ?? createLogger()
      logger.error({ err }, 'admission drain failed')
    })
  }

  async submit(job: AdmissionJob<P>): Promise<AdmissionOutcome> {
    if (!this.hasResources()) return { kind: 'refused' }
    if (job.kind === 'coordinator') {
      const done = this.deps.tracker.runCoordinator(() => this.deps.start(job, false))
      return { kind: 'started', done }
    }
    return this.serial(async (): Promise<AdmissionOutcome> => {
      if ((await this.deps.store.queuedCount()) === 0 && this.hasSlot()) {
        return { kind: 'started', done: this.launch(job, this.deps.tracker.begin(job.kind)) }
      }
      const { position } = await this.deps.store.enqueue(job.ref, JSON.stringify(job.payload))
      this.deps.onQueued?.(job)
      return { kind: 'queued', position }
    })
  }

  /** Admit queued heads while slots are free (after a run ends, and on startup to restore the queue). */
  async drain(): Promise<void> {
    if (this.retry) {
      clearTimeout(this.retry)
      this.retry = undefined
      this.deps.tracker.syncSkillCount()
    }
    try {
      while (this.hasSlot()) {
        if (!(await this.serial(() => this.handoff()))) return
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
      if (this.deps.store.isOpen()) this.drainLogged()
    }, 250).unref()
  }

  private async handoff(): Promise<boolean> {
    const { store, tracker } = this.deps
    if (this.undequeued) {
      const applied = await store.handoff(this.undequeued.seq, { deferred: false })
      this.undequeued = undefined
      return applied
    }
    if (!this.hasSlot()) return false
    const head = await store.queueHead()
    if (!head || !this.hasSlot()) return false
    const job = { ref: head.ref, payload: JSON.parse(head.payloadJson) as P }
    let settle: (ok: boolean) => void = () => undefined
    // False when the handoff write failed or was refused: nothing was dequeued.
    const committed = new Promise<boolean>(resolve => (settle = resolve))
    const { claim, state } = this.queueClaim(head.seq, job, committed)
    let refusal: RefusalRow | undefined
    let done: Promise<void>
    const launched = this.hasResources()
    if (launched) {
      done = this.launch(job, tracker.begin('skill'), claim)
    } else {
      const refused = await this.refuse(job, committed)
      refusal = refused.refusal
      done = refused.done
    }
    done.catch((err: unknown) => {
      const logger = this.deps.logger ?? createLogger()
      logger.error({ jobRef: job.ref, err }, 'queued skill job failed')
    })
    let applied = false
    try {
      applied = await store.handoff(head.seq, {
        deferred: state.deferred,
        ...(refusal && { refusal }),
      })
    } catch (error) {
      // A started, non-deferred job must be dequeued later, never started twice.
      if (launched && !state.deferred) this.undequeued = { seq: head.seq }
      throw error
    } finally {
      settle(applied)
    }
    return applied
  }

  private queueClaim(
    seq: number,
    job: { ref: string; payload: P },
    committed: Promise<boolean>,
  ): { claim: QueueClaim; state: { deferred: boolean } } {
    const { store, recordRefusal } = this.deps
    const state = { deferred: false }
    const claim: QueueClaim = {
      committed,
      async deferStart() {
        state.deferred = true
        if (!(await committed)) return false
        const refused = await recordRefusal?.(job, false)
        const outcome = await store.markOpening(seq, refused?.row)
        if (outcome === 'refused') refused?.notify()
        return outcome === 'opened'
      },
      async acknowledge() {
        if (!state.deferred) return
        await store.acknowledge(job.ref)
        state.deferred = false
      },
    }
    return { claim, state }
  }

  /** Remove a not-yet-started job; successors move up. */
  cancel(ref: string): Promise<boolean> {
    return this.serial(() => this.deps.store.cancel(ref))
  }

  /** Queue order (FIFO) of waiting job refs. */
  async queuedRefs(): Promise<string[]> {
    await this.ready
    return this.deps.store.queuedRefs()
  }

  async queuedCount(): Promise<number> {
    await this.ready
    return this.deps.store.queuedCount()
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

  private async refuse(
    job: { ref: string; payload: P },
    committed: Promise<boolean>,
  ): Promise<{ done: Promise<void>; refusal: RefusalRow | undefined }> {
    const refused = await this.deps.recordRefusal?.(job, true)
    const done = committed.then(ok => {
      if (!ok) return
      if (refused) return refused.notify()
      if (this.deps.onRefused) return this.deps.onRefused(job.payload)
      const logger = this.deps.logger ?? createLogger()
      logger.warn({ jobRef: job.ref }, 'queued job refused at capacity')
    })
    return { done, refusal: refused?.row }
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
      if ((!claim || (await claim.committed)) && !this.retry) await this.drain()
    }
    const start = async () => this.deps.start({ ...job, finish }, claim !== undefined, claim)
    return start().finally(finish)
  }
}
