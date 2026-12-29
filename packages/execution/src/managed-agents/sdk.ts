/**
 * The Managed Agents SDK seam (ADR-004). It wraps the Claude Managed Agents beta
 * API behind a fake-able boundary so the `managed-agents` provider can be tested
 * with an in-memory fake — no Anthropic cloud, no beta endpoint (architecture.md
 * Module Rules: wrap external SDKs where a test needs a fake).
 *
 * This is the LOW-LEVEL session surface the provider maps jobs onto; the
 * provider itself exposes the five-operation `SandboxProvider` contract (#53).
 */

import type { Effort, NetworkRules } from '@learnn/shared'
import type { SkillFile } from '../repository-workspace/marketplace.js'

/** A tool the session only describes: the service runs it and sends the result back. */
export interface CustomTool {
  readonly type: 'custom'
  readonly name: string
  readonly description: string
  readonly input_schema: Record<string, unknown> & { type: 'object' }
}

/** The agent definition for a session: the instruction and the repository skills loaded. */
export interface AgentDefinition {
  readonly tools?: readonly ({ readonly type: 'agent_toolset_20260401' } | CustomTool)[]
  /** Replaces the configured agent's model; without effort the model's own default applies. */
  readonly model?: { readonly id: string; readonly effort?: Effort }
  /** The instruction the agent runs. */
  readonly prompt: string
  /** Repository skills loaded into the session (AC-1). */
  readonly skills: readonly string[]
  /** Custom skills at an explicit version; they replace those of the configured agent. */
  readonly pluginSkills?: readonly { readonly skillId: string; readonly version: string }[]
}

/** The cloud environment definition: the repository mounted at the recorded commit (AC-1). */
export interface CloudEnvironmentDefinition {
  /** Repository to mount (e.g. `owner/name`). */
  readonly repo: string
  /** The recorded commit the repository is mounted at — never a moving ref. */
  readonly commit: string
  /** Overrides the configured cloud environment. */
  readonly cloudId?: string
}

/**
 * The full session-open definition. It carries NO credentials: no company-tool
 * API key and no Managed Agents vault env-var credential is ever placed here
 * (ADR-004 invariant). Connectors are `custom` tools in `agent.tools`, answered
 * by the service: they never use `mcp`.
 */
export interface SessionDefinition {
  readonly agent: AgentDefinition
  readonly environment: CloudEnvironmentDefinition
  /** Verified patch mounted for the initial setup turn only. */
  readonly patchFileId?: string
  /**
   * The credential proxy as an MCP server (#55): its tunnel endpoint plus the
   * job-bound capability token. The only credential-bearing field — and it is
   * not a company key. Absent when no proxy is wired.
   */
  readonly mcp?: { readonly url: string; readonly token: string }
}

/** A handle to an opened Managed Agents session. */
export interface ManagedAgentsSession {
  readonly sessionId: string
}

/**
 * An event streamed back from a session. The provider maps these onto the
 * `SandboxEvent` surface; `failed` carries the reason so the thread can surface
 * a clear notice (edge case: stream interrupted / session dropped).
 */
export type ManagedAgentsEvent =
  | { readonly type: 'memory-proposal'; readonly id: string; readonly input: unknown }
  | {
      readonly type: 'connector-call'
      readonly id: string
      readonly name: string
      readonly input: unknown
    }
  | { readonly type: 'started' }
  | { readonly type: 'input-received'; readonly text: string }
  | { readonly type: 'output'; readonly text: string }
  | { readonly type: 'stopped' }
  | { readonly type: 'completed' }
  | { readonly type: 'failed'; readonly reason: string; readonly beforeTurn?: true }

/** The events that wait for a tool result. */
export type ToolCall = Extract<ManagedAgentsEvent, { id: string }>

/** One event of a session's recorded history: a stable id (the resume cursor) and its mapping. */
export interface HistoryEntry {
  readonly id: string
  /** `null` when the raw event has no meaning for a run (it still advances the cursor). */
  readonly event: ManagedAgentsEvent | null
}

/** Raised when the Managed Agents beta API rejects a session open (AC-1 edge case). */
export class ManagedAgentsSessionError extends Error {
  constructor(
    message: string,
    readonly reason?: unknown,
  ) {
    super(message)
    this.name = 'ManagedAgentsSessionError'
  }

  /** The HTTP status, when that is the reason: the retry policy reads it. */
  get status(): number | undefined {
    return typeof this.reason === 'number' ? this.reason : undefined
  }
}

/** The Skills API refused a skill: its content or its name, not the service. */
export class SkillRefusedError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'SkillRefusedError'
  }
}

/** Custom skills, as the plugin sync consumes them. `name` is the upload's top directory. */
export interface SkillsApi {
  createSkill(
    name: string,
    files: readonly SkillFile[],
  ): Promise<{ skillId: string; version: string }>
  addVersion(
    skillId: string,
    name: string,
    files: readonly SkillFile[],
  ): Promise<{ version: string }>
}

export interface ProvisionEnvironmentRequest {
  readonly cloudId?: string
  readonly name: string
  readonly network: NetworkRules
}

/**
 * The Managed Agents session API, as the provider consumes it. Exactly the
 * operations a session lifecycle needs: open, feed input, stream events, close.
 */
export interface ManagedAgentsSdk {
  /** Open a session with the agent + cloud environment definitions, beta pinned. */
  openSession(definition: SessionDefinition): Promise<ManagedAgentsSession>
  /** Run a separate setup turn and return the id of its confirmed end. */
  runSetup?(sessionId: string, command: string): Promise<string>
  uploadPatch?(patch: string): Promise<string>
  capturePatch?(sessionId: string, baseCommit: string, maxBytes: number): Promise<string | null>
  /** Post a thread message to the session as a session event (AC-2). */
  sendEvent(sessionId: string, text: string): Promise<void>
  sendToolResult(sessionId: string, id: string, text: string, isError?: boolean): Promise<void>
  /** The session's streamed events; completes when the session is terminal. */
  events(sessionId: string): AsyncIterable<ManagedAgentsEvent>
  /** Close the session cleanly (AC-4). */
  closeSession(sessionId: string): Promise<void>
  /**
   * The whole recorded history, oldest first. A run continued in a later invocation reads it
   * instead of a live stream: an event id is the cursor, so nothing depends on a connection.
   */
  readHistory?(sessionId: string): Promise<readonly HistoryEntry[]>
  /**
   * Creates the cloud environment, or updates `cloudId`, and returns its id. Rejects unless the
   * API confirms exactly these rules.
   */
  provisionEnvironment?(request: ProvisionEnvironmentRequest): Promise<string>
}
