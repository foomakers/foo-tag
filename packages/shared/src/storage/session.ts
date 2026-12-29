import type { Readable } from '../read.js'
import type { ThreadKey } from './collaboration.js'
import type { LimitScope, Limits, Tariff, Totals } from './budget-arithmetic.js'

/** Ledger keys of one request: the run, the job and the calendar day it is billed to. */
export type LedgerKeys = Readonly<Record<LimitScope, string>>

/** `LedgerKeys` plus the provider month (`providerMonthKey`) the request is billed to. */
export type SpendKeys = LedgerKeys & {
  readonly month: string
  readonly settlementId?: string | undefined
}

export interface TokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
}

/** Spend of one provider in a month, plus actual token counts for subscriptions. */
export interface ProviderMonth extends Partial<TokenUsage> {
  readonly provider: string
  readonly used: number
  readonly cap?: number
}

/** The 80% alert of a provider month (`at` is ISO). */
export interface CapAlert {
  readonly provider: string
  readonly month: string
  readonly spentMicro: number
  readonly capMicro: number
  readonly at: string
}

export interface ActiveBlock {
  readonly scope: string
  readonly reason: string
}

export interface LedgerRow {
  readonly scope: LimitScope
  readonly key: string
  readonly used: number
}

/** A queued skill job as the admission queue stores it (payload is opaque JSON). */
export interface QueuedJob {
  /** Queue position identity: FIFO by `seq`, never by timestamps. */
  readonly seq: number
  readonly ref: string
  readonly payloadJson: string
}

/** A refusal to deliver to the requester, persisted together with the dequeue. */
export interface RefusalRow {
  readonly ref: string
  readonly channelId: string
  readonly threadTs: string
  readonly text: string
}

export type TimingSampleKind = 'reaction' | 'progress' | 'ready'

export interface PilotCounts {
  readonly jobs: number
  readonly skills: number
  readonly answers: number
  readonly mentions: number
}

export interface BudgetCheckRequest {
  readonly runId: string
  readonly jobId: string
  readonly model: string
  /** Provider billed for `model`; `undefined` is refused. */
  readonly provider: string | undefined
  /** Upper bound for capped input spend, or null if unavailable. */
  readonly promptTokens: number | null
  readonly maxOutputTokens: number
}

export interface PlacedBlock {
  readonly id: number
  readonly binding: LimitScope | 'month' | 'provider' | 'tariff' | 'input'
  readonly reason: string
  /** True only for the caller whose claim inserted the block. */
  readonly fresh: boolean
}

export type BudgetCheck =
  | { readonly allowed: true; readonly worstCase: number }
  | ({ readonly allowed: false } & PlacedBlock)

/** Budget Control: limits, tariffs, spend ledger and budget blocks. */
export interface BudgetStore {
  /** Single-row write: upsert the limit of a scope. */
  setLimit(scope: LimitScope, limitMicro: number): Promise<void>
  getLimits(): Promise<Limits>
  /** Single-row write: upsert the tariff of a model. */
  setTariff(model: string, tariff: Tariff): Promise<void>
  /** Subscriptions use only their activated prices, even if the model also has an API tariff. */
  getTariff(model: string, provider?: string): Promise<Tariff | undefined>
  /**
   * Conditional write: clear active `budget` blocks placed on a Europe/Rome day before
   * the day of `at` (`month:` blocks: in a month before the month of `at`); other block
   * types are untouched. Returns the number cleared.
   */
  sweepBlocks(at: Date): Promise<number>
  /** Spent micro-dollars per scope for the given keys (0 when unbilled). */
  spent(keys: LedgerKeys): Promise<Totals>
  /**
   * All-or-nothing write (sweep + block): clears stale blocks (`month:` blocks expire with the Rome month, not the day), decides the request
   * from the state read in the same unit (tariff, limits, spend; `budget-arithmetic`) and,
   * when refused, places the block. The block is an idempotent claim: of N concurrent
   * refusals for one scope exactly one gets `fresh: true`, the rest reuse its id. A failure
   * while placing the block also undoes the sweep.
   */
  checkBudget(request: BudgetCheckRequest, at: Date): Promise<BudgetCheck>
  /** Single-row write: upsert the monthly cap of a provider; `undefined` removes it. */
  setProviderCap(provider: string, capMicro: number | undefined): Promise<void>
  getProviderCaps(): Promise<Record<string, number>>
  /**
   * All-or-nothing write (sweep + block): when a limit or `provider`'s cap is configured,
   * place (or reuse) the `run:<runId>` block for a run no finite cap can cover (day, job,
   * run limits first, else the provider cap); `undefined` when none applies.
   */
  managedBlock(runId: string, provider: string, at: Date): Promise<PlacedBlock | undefined>
  /**
   * All-or-nothing write: add cost to the run, job, day and provider month, and usage to that month.
   * A supplied settlement ID is claimed in the same write. Replays of that ID do nothing.
   */
  addSpend(keys: SpendKeys, costMicro: number, usage?: TokenUsage): Promise<void>
  /** Providers capped or billed in `month` (YYYY-MM), sorted by provider; `[]` without the tables. */
  providerMonths(month: string): Promise<readonly ProviderMonth[]>
  /**
   * Conditional write: record the 80% alert of `provider` for the month of `at`; returned
   * only to the caller that inserted it, `undefined` when uncapped, below 80% or recorded.
   */
  recordCapAlert(provider: string, at: Date): Promise<CapAlert | undefined>
  capAlerts(month: string): Promise<readonly CapAlert[]>
  /** Active `budget` blocks of `day` (`month:` blocks: of its Rome month), oldest first. */
  activeBlocks(day: string): Promise<readonly ActiveBlock[]>
  /** Newest run ledger key starting with `prefix`. */
  lastRunKey(prefix: string): Promise<string | undefined>
  /** Operator view; `unavailable` before the ledger table exists. */
  ledger(day: string): Promise<
    Readable<{
      usage: LedgerRow[]
      limits: Limits
      blocks: readonly ActiveBlock[]
    }>
  >
}

/** Durable admission FIFO for skill runs and the start-handoff states. */
export interface AdmissionStore {
  /** False once the adapter is closed; background retries stop. */
  isOpen(): boolean
  /** Single-row write: append to the FIFO; returns its `seq` and 1-based position. */
  enqueue(ref: string, payloadJson: string): Promise<{ seq: number; position: number }>
  /** Oldest queued job (lowest `seq`), if any. Fails transient when the store is not writable. */
  queueHead(): Promise<QueuedJob | undefined>
  queuedRefs(): Promise<string[]>
  queuedCount(): Promise<number>
  /** Conditional write: remove a queued job by ref; false when it was not queued. */
  cancel(ref: string): Promise<boolean>
  /**
   * All-or-nothing write (≤3 items), applied only while job `seq` is still queued:
   * remove it from the queue, move it to `starting` when `deferred`, and persist
   * `refusal`. Returns false, writing nothing, when the job already left the queue.
   */
  handoff(seq: number, options: { deferred: boolean; refusal?: RefusalRow }): Promise<boolean>
  /**
   * All-or-nothing write (≤2 items), applied only while job `seq` is `starting`: remove it
   * from `starting` and either record it as an unconfirmed start (`opened`, never replayed)
   * or persist `refusal` (`refused`). `gone` writes nothing.
   */
  markOpening(seq: number, refusal?: RefusalRow): Promise<'opened' | 'refused' | 'gone'>
  /** Conditional write: forget the unconfirmed start of `ref`; no-op when absent. */
  acknowledge(ref: string): Promise<void>
  /** Refs of starts whose outcome is unknown and need reconciliation. */
  unconfirmedStarts(): Promise<string[]>
  /**
   * Idempotent claim: every interrupted `starting` job returns to the queue once,
   * keeping its original `seq`; safe to re-run after a crash.
   */
  restoreStarting(): Promise<void>
  /** Single-row write: publish the number of skill slots in use. */
  setActiveSkills(active: number): Promise<void>
  listRefusals(): Promise<RefusalRow[]>
  /** Single-row write: forget a delivered refusal. */
  deleteRefusal(ref: string): Promise<void>
}

/** Pilot KPI counters and latency samples. */
export interface PilotStore {
  /** Single-row writes; repeating the same id is a no-op. */
  completeJob(jobId: string): Promise<void>
  useSkill(repo: string, skill: string): Promise<void>
  mention(eventId: string): Promise<void>
  /** Conditional write: recorded only when the mention exists. */
  answered(eventId: string): Promise<void>
  /** Counts; a missing table counts as 0. */
  pilotCounts(): Promise<PilotCounts>
  /** Idempotent claim: the first sample of (correlation, kind) wins, later ones are ignored. */
  captureTiming(
    correlation: string,
    kind: TimingSampleKind,
    startedMs: number,
    observedMs: number,
  ): Promise<void>
  /** Elapsed ms of every sample; [] when the table is missing. */
  timings(): Promise<{ kind: TimingSampleKind; ms: number }[]>
}

/** A skill run waiting in admission or running. Never its input. */
export type ThreadRun = Readonly<ThreadKey> & {
  readonly id: string
  readonly state: 'queued' | 'running'
  /** ISO UTC time the run entered `state`. */
  readonly at: string
}

/** Skill runs in progress, one record per run. */
export interface ThreadRunStore {
  /** Single-row write: upsert by `id`. */
  putThreadRun(run: ThreadRun): Promise<void>
  /** Idempotent: ending an unknown run is not an error. */
  endThreadRun(id: string): Promise<void>
  /** In id order; `unavailable` on an older schema. */
  threadRuns(): Promise<Readable<ThreadRun[]>>
}

export interface RunCounts {
  readonly active: number
  readonly blocked: number
}

/** Read models for the operator surfaces; each is `unavailable` on an older schema. */
export interface SessionReads {
  runCounts(): Promise<Readable<RunCounts>>
  budgetConsumption(): Promise<Readable<number>>
  activeSkillRuns(): Promise<Readable<number>>
  queuedJobs(includeStarting: boolean): Promise<Readable<number>>
}

export type SessionStore = BudgetStore & AdmissionStore & PilotStore & ThreadRunStore & SessionReads
