/**
 * The sandbox-provider contract (ADR-004). The `execution` context exposes ONE
 * interface with exactly five operations — start job, send input, events, stop,
 * result — and two implementations selected by configuration: `managed-agents`
 * (first) and `docker-pi` (later). This story defines the contract and an
 * in-memory fake only; the real implementations land in their own stories.
 *
 * Invariants every provider implementation MUST honor (ADR-004; enforcement
 * lives in each implementation, out of scope here):
 *  - Writes to company tools go only through the credential proxy — no API key
 *    is placed in any sandbox.
 *  - An `operations` row is recorded before every external write.
 *  - Job state, budget and triage stay in our service; the provider only runs
 *    the agent.
 */

import type { PatchRecord, UncertainWrite } from '@learnn/shared'
import type { SandboxSnapshot } from './environment/start-plan.js'
import type { ProposeMemory } from './propose-memory.js'
import type { PluginSkill } from './repository-workspace/skill-validator.js'

/** The thread a run serves and the member who asked for it. */
export interface RunRequester {
  readonly teamId: string
  readonly channelId: string
  readonly threadTs: string
  readonly userId: string
}

/** Keeps the thread's sandbox after the run, so that the thread's next run can continue it. */
export interface KeepSandbox {
  /** The thread; it has at most one kept sandbox. */
  readonly key: string
  /** pi: how long the sandbox waits for that run; 0 ends it with this one. */
  readonly minutes: number
  /** The sandbox to continue: the id of the job that created it. Absent ⇒ a new one. */
  readonly resume?: {
    readonly sandboxId: string
    readonly cursor?: string
    readonly commit?: string
  }
}

/** Where a run of a kept sandbox works. */
export type Restored =
  | { readonly state: 'same-sandbox' | 'same-session' }
  | { readonly state: 'new-sandbox'; readonly commit: string }

/** A GitHub repository name, UTC date and random suffix. Bound lookups before hitting storage. */
export const isPatchName = (name: string) => /^[a-zA-Z0-9_.-]{1,100}-\d{8}-[a-f0-9]{12}$/.test(name)

/** Request to start a sandboxed job. */
export interface StartJobRequest {
  /** Thread-bound callback executed by the host. */
  readonly proposeMemory?: ProposeMemory
  /** Service-assigned identity for a resumed run. New standalone jobs start generation one. */
  readonly run?: { readonly id: string; readonly generation: number }
  /** `<team>/<channel>/<thread>` the job serves: prefixes the ids its model spend is billed to. */
  readonly thread?: string
  /** Whose Connectors the run may call; absent ⇒ no Connector tools. */
  readonly requester?: RunRequester
  /** Channel the job originates from; drives per-channel provider choice. */
  readonly channelId: string
  /** Repository the job operates on (e.g. `owner/name`). */
  readonly repo: string
  /** Apply on a fresh checkout. The provider verifies and reads the object at startup. */
  readonly patch?: Pick<PatchRecord, 'name' | 'baseCommit'>
  /** What the thread's environment starts it with; absent without environments. */
  readonly snapshot?: SandboxSnapshot | undefined
  /** The instruction the agent runs. */
  readonly prompt: string
  /** The plugin skill it was started for: without it nothing starts. */
  readonly pluginSkill?: string
  /** The channel's plugin skills, when another process resolved them. */
  readonly plugins?: readonly PluginSkill[] | undefined
  /** A provider that can start a single turn with input acknowledges it on the handle. */
  readonly initialInput?: string
  readonly keep?: KeepSandbox
}

/** Handle to a started job. */
export interface SandboxJob {
  readonly jobId: string
  readonly initialInputSent?: boolean
  /** Thread runs report the checkout even when the sandbox ends with this run. */
  readonly restored?: Restored
}

/** Terminal outcome of a job. */
export type SandboxJobStatus = 'completed' | 'stopped' | 'failed'

/** An event emitted over a job's lifecycle. */
export type SandboxEvent =
  | { readonly type: 'started'; readonly jobId: string }
  | { readonly type: 'output'; readonly jobId: string; readonly text: string }
  | { readonly type: 'input-received'; readonly jobId: string; readonly text: string }
  | { readonly type: 'stopped'; readonly jobId: string }
  | { readonly type: 'completed'; readonly jobId: string }

/** Final result of a job, available once it reaches a terminal state. */
export interface SandboxResult {
  readonly jobId: string
  readonly status: SandboxJobStatus
  readonly output: string
  /** The stream ended without confirming that the remote session ended. */
  readonly disconnected?: boolean
  /** Managed Agents ended, but patch capture/notification has not been confirmed. */
  readonly patchCapturePending?: true
  /** The sandbox waits for the thread's next run, which continues it from `cursor`. */
  readonly kept?: { readonly cursor?: string }
  /** The run goes on in a later invocation: this is not its end. */
  readonly yielded?: true
  /** Writes whose outcome is unknown; absent without any, or when a later invocation reports them. */
  readonly uncertain?: readonly UncertainWrite[]
}

/**
 * A sandbox provider. The surface is exactly these five operations (ADR-004);
 * nothing is added to it without amending that decision.
 */
export interface SandboxProvider {
  /** Start a job and return its handle. */
  startJob(request: StartJobRequest): Promise<SandboxJob>
  /** Feed input to a running job. */
  sendInput(jobId: string, input: string): Promise<void>
  /** The job's event stream; completes when the job reaches a terminal state. */
  events(jobId: string): AsyncIterable<SandboxEvent>
  /** Stop a running job. */
  stop(jobId: string): Promise<void>
  /** The job's terminal result. */
  result(jobId: string): Promise<SandboxResult>
}

/** The initial prompt may have reached the sandbox despite a failed start. */
export class PromptDeliveryUnknownError extends Error {}

/** The session to continue no longer takes requests: the thread needs a new sandbox. */
export class SessionUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('the session is no longer available', options)
    this.name = 'SessionUnavailableError'
  }
}

/** Raised when a job is referenced that the provider does not know. */
export class UnknownJobError extends Error {
  constructor(readonly jobId: string) {
    super(`unknown job: ${jobId}`)
    this.name = 'UnknownJobError'
  }
}

/**
 * `sendInput` lost the provider's answer (network drop, timeout): the input may
 * or may not have been accepted. Any other rejection is a confirmed refusal.
 */
export class InputDeliveryUnknownError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('input delivery outcome is unknown', options)
    this.name = 'InputDeliveryUnknownError'
  }
}
