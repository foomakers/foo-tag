import type { AgentId, SandboxSnapshot } from '../environment.js'
import type { Readable } from '../read.js'
import type { WriteOutcome } from './index.js'
import type { UncertainOperation } from './integrity.js'

export type ProxyAuditOutcome =
  | 'ok'
  | 'rejected-auth'
  | 'rejected-grant'
  | 'rejected-no-key'
  | 'upstream-error'

/** Why the egress proxy refused a destination. */
export type EgressDenialReason =
  | 'network-none'
  | 'domain-not-allowed'
  | 'port-not-allowed'
  | 'address-not-public'

/** Credential-proxy audit row. Deliberately has no body field: bodies are never recorded. */
export interface ProxyAuditRecord {
  readonly method: string
  readonly path: string
  readonly outcome: ProxyAuditOutcome
  readonly bytes?: number
}

/** Credential-proxy audit log: append-only, in call order. */
export interface ProxyAuditSink {
  /** Stores only the typed fields: extra properties (e.g. a body) are never persisted. */
  record(entry: ProxyAuditRecord): Promise<void>
}

/** Model-proxy call metadata. Never a prompt or response body. */
export interface ProxyCallMetadata {
  job: string
  run: string
  generation: number
  method: string
  path: string
  outcome:
    | 'forward'
    | 'rejected-capability'
    | 'refused-provider'
    | 'refused-budget'
    | 'invalid-request'
  bytes: number
  timestamp: number
}

/** Model-proxy audit log: append-only, read back in append order. */
export interface ModelProxyAudit {
  /** Stores only the metadata fields: extra properties (e.g. a body) are never persisted. */
  append(row: ProxyCallMetadata): Promise<void>
  rows(): Promise<ProxyCallMetadata[]>
}

/** A destination the egress proxy refused. Never a path, header or body. */
export interface EgressDenial {
  run: string
  host: string
  port: number
  reason: EgressDenialReason
  timestamp: number
}

/** Egress refusals: append-only, read back in append order. */
export interface EgressDenials {
  /** Stores only the typed fields: extra properties are never persisted. */
  append(row: EgressDenial): Promise<void>
  rows(): Promise<EgressDenial[]>
}

/** A write of a run whose outcome is unknown; the thread is told when the run ends. */
export interface UncertainWrite extends UncertainOperation {
  /** The tool has no lookup: only a check by hand settles it. */
  readonly unverifiable?: boolean
}

/**
 * A managed-agents run that outlives one invocation: where to resume it (session + history
 * cursor), what was already shown (progress message) and done (answered tools, posted result).
 */
export interface RunCheckpoint {
  /** Conversation key: the FIFO group of the thread the run serves. */
  readonly conversation: string
  readonly runId: string
  readonly sessionId: string
  /** Skills and conversations without an environment stop at completion. */
  readonly oneShot?: { readonly repo: string; readonly commit: string }
  /** The event before the run's first, when it continued a session that had earlier runs. */
  readonly from?: string
  /** History cursor of the last event consumed; absent before the first event. */
  readonly cursor?: string
  /** Timestamp of the progress message updated in place across invocations. */
  readonly progressTs?: string
  /** Text shown on the progress message so far; a continuation appends to it. */
  readonly progressText?: string
  readonly startedAt: number
  /** Number of continuations enqueued so far (dedup id `continue:<runId>:<n>`). */
  readonly continuation: number
  /** `custom_tool_use_id`s already answered; never answered twice. */
  readonly answeredToolIds: readonly string[]
  /** Writes left uncertain so far, not stated in the thread yet. */
  readonly uncertain?: readonly UncertainWrite[]
  /** Teardown finished. Redelivery only owes the reply and local bookkeeping. */
  readonly captured?: 'completed' | 'failed' | 'stopped' | 'capped'
  /** The final result was posted; a redelivery must not post it again. */
  readonly posted: boolean
}

/** A checkpointed run as the dashboard reads it. Never its text. */
export type ActiveRun = Pick<RunCheckpoint, 'conversation' | 'startedAt'>

/** Run checkpoints, one per conversation and run. */
export interface RunCheckpointRepository {
  get(conversation: string, runId: string): Promise<RunCheckpoint | undefined>
  /** Overwrites the checkpoint of the same conversation and run. */
  put(checkpoint: RunCheckpoint): Promise<void>
  /** Idempotent: deleting an absent checkpoint is not an error. */
  delete(conversation: string, runId: string): Promise<void>
  /** The runs of one conversation that are still checkpointed. */
  forConversation(conversation: string): Promise<RunCheckpoint[]>
  /** The runs of every conversation that are still checkpointed. */
  active(): Promise<Readable<ActiveRun[]>>
}

/** The sandbox a thread's code requests run in, kept between its runs (ADR-025). */
export interface ThreadSandbox {
  /** The thread's job key. */
  readonly conversation: string
  /** Absent without an environment. */
  readonly agent?: AgentId
  /** pi: the container; Managed Agents: the session. */
  readonly sandboxId: string
  /** Managed Agents: the last history event its runs consumed. */
  readonly cursor?: string
  readonly state: 'active' | 'idle' | 'stopped'
  /** When the sandbox was created. */
  readonly startedAt: number
  readonly lastRunEndedAt?: number
  /** The commit it started from. */
  readonly commit?: string
  /** A zero-idle explicit restore carries this reference through completion and one work request. */
  readonly pendingPatch?: Pick<PatchRecord, 'name' | 'baseCommit'>
  /** Stopped Managed Agents session still owes capture; retry from this time. */
  readonly capturePendingUntil?: number
  /** What it started with; absent without an environment. */
  readonly snapshot?: SandboxSnapshot
  /** While active: what the run's progress message says of a restored sandbox. */
  readonly notice?: string
  /** The thread's latest run results, oldest first: context for a new sandbox. */
  readonly results: readonly { readonly at: number; readonly text: string }[]
}

/** The sandbox of each thread, one per conversation. */
export interface ThreadSandboxRepository {
  get(conversation: string): Promise<ThreadSandbox | undefined>
  /** Single-row upsert replacing the whole record. */
  put(sandbox: ThreadSandbox): Promise<void>
  /** Atomically stop this exact idle record. Only the winner may capture its session. */
  stopIfIdle(observed: ThreadSandbox): Promise<boolean>
  /** Replace only the exact observed state, never a newer sandbox. */
  replaceIfCurrent(observed: ThreadSandbox, next: ThreadSandbox): Promise<boolean>
  /** Every thread's, in no order. */
  list(): Promise<ThreadSandbox[]>
}

/** Metadata for a verified patch. Keep the record after the object expires. */
export interface PatchRecord {
  readonly teamId: string
  readonly channelId: string
  readonly name: string
  readonly repo: string
  readonly baseCommit: string
  readonly objectKey: string
  readonly hash: string
  /** Epoch milliseconds. */
  readonly expiresAt: number
}

export interface PatchRepository {
  /** Conditional write: create only if the name is unused in this team's channel. */
  create(patch: PatchRecord): Promise<WriteOutcome>
  get(teamId: string, channelId: string, name: string): Promise<PatchRecord | undefined>
}

/** Execution ports: audit logs, egress refusals, run checkpoints, thread sandboxes and patches. */
export interface ExecutionStore {
  readonly proxyAudit: ProxyAuditSink
  readonly modelAudit: ModelProxyAudit
  readonly egressDenials: EgressDenials
  readonly runCheckpoints: RunCheckpointRepository
  readonly threadSandboxes: ThreadSandboxRepository
  readonly patches: PatchRepository
}
