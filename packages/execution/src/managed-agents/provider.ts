import type {
  SandboxEvent,
  SandboxJob,
  SandboxJobStatus,
  SandboxProvider,
  SandboxResult,
  StartJobRequest,
} from '../sandbox-provider.js'
import type { ProxyAccess } from '../credential-proxy/session-provision.js'
import { memoryTool, type ProposeMemory } from '../propose-memory.js'
import {
  InputDeliveryUnknownError,
  PromptDeliveryUnknownError,
  UnknownJobError,
} from '../sandbox-provider.js'
import { ManagedAgentsSessionError } from './sdk.js'
import { AsyncQueue } from './async-queue.js'
import type {
  HistoryEntry,
  ManagedAgentsEvent,
  ManagedAgentsSdk,
  SessionDefinition,
} from './sdk.js'

const builtinToolset = { type: 'agent_toolset_20260401' } as const

/** The mount spec for a repository: the recorded commit and the skills to load (AC-1). */
export interface SessionMount {
  readonly commit: string
  readonly skills: readonly string[]
}

/**
 * Resolves what a repository mounts as: the recorded commit the session runs
 * against and the repository skills loaded. Kept a seam so the commit is pinned
 * by our service (not the provider) — job state stays ours (AC-4, ADR-004).
 */
export type MountResolver = (repo: string) => Promise<SessionMount>

export interface ManagedAgentsProviderDeps {
  readonly sdk: ManagedAgentsSdk & {
    /** For transports that deliver the prompt separately from session creation. */
    startTurn?(
      sessionId: string,
      prompt: string,
      signal: AbortSignal,
    ): Promise<AsyncIterable<ManagedAgentsEvent>>
  }
  readonly resolveMount: MountResolver
  /** Per-job credential-proxy access (#55): endpoint + capability token only. */
  readonly provisionProxy?: () => ProxyAccess | Promise<ProxyAccess>
}

/** A run continued in a new invocation: where it stands and how to hand control back. */
export interface ResumeRequest {
  readonly sessionId: string
  /** Id of the last history event already consumed; absent on a first read. */
  readonly cursor?: string
  /** `custom_tool_use_id`s already answered; never answered again. */
  readonly answeredToolIds: readonly string[]
  readonly proposeMemory?: ProposeMemory
  /** Output after the cursor, in order. */
  readonly onOutput?: (text: string) => Promise<void>
  /** After each answered tool call, so a crash resumes without repeating it. */
  readonly onCheckpoint?: (state: {
    cursor?: string
    answeredToolIds: readonly string[]
  }) => Promise<void>
  /** True once the invocation must hand over (the deadline guard). */
  readonly shouldYield: () => boolean
  readonly pollMs?: number
  readonly sleep?: (ms: number) => Promise<void>
}

export interface ResumeOutcome {
  /** `yielded`: the session still runs; continue from `cursor`. */
  readonly status: SandboxJobStatus | 'yielded'
  /** Every output of the session so far, not only what this invocation relayed. */
  readonly output: string
  readonly cursor?: string
  readonly answeredToolIds: readonly string[]
}

const POLL_MS = 3000

interface JobState {
  readonly stream: AbortController
  readonly sessionId: string
  readonly events: AsyncQueue<SandboxEvent>
  readonly outputs: string[]
  readonly proxy: ProxyAccess | undefined
  status: SandboxJobStatus | undefined
  close: Promise<void> | undefined
  terminal: boolean
  stopping: boolean
  revoked: boolean
}

/**
 * The `managed-agents` sandbox provider (ADR-004): one Managed Agents session
 * per job, the agent + cloud environment opened with the beta header pinned, the
 * repository mounted at the recorded commit, repository skills loaded (AC-1).
 *
 * Job state, budget and triage stay in our service — this provider only runs the
 * agent: it derives status and coalesced output from the session's own event
 * stream and never asks the provider for either (AC-4). Writes remain the
 * credential proxy's job (#55), separate from the repository read grant.
 */
export class ManagedAgentsSandboxProvider implements SandboxProvider {
  private readonly jobs = new Map<string, JobState>()

  constructor(private readonly deps: ManagedAgentsProviderDeps) {}

  async startJob(request: StartJobRequest): Promise<SandboxJob> {
    const mount = await this.deps.resolveMount(request.repo)
    const proxy = await this.deps.provisionProxy?.()
    const definition: SessionDefinition = {
      agent: {
        prompt: request.prompt,
        skills: mount.skills,
        ...(request.proposeMemory
          ? { tools: [builtinToolset, { type: 'custom', ...memoryTool }] }
          : {}),
      },
      environment: { repo: request.repo, commit: mount.commit },
      ...(proxy === undefined ? {} : { mcp: proxy.mcp }),
    }
    const session = await this.openSession(definition, proxy)
    const stream = new AbortController()
    const { sdk } = this.deps
    const events = await this.beginTurn(session.sessionId, request, stream, proxy)
    const state: JobState = {
      stream,
      sessionId: session.sessionId,
      events: new AsyncQueue<SandboxEvent>(),
      outputs: [],
      proxy,
      status: undefined,
      close: undefined,
      terminal: false,
      stopping: false,
      revoked: false,
    }
    this.jobs.set(session.sessionId, state)
    proxy?.onDrop?.(() => this.onDrop(state))
    void this.pump(session.sessionId, state, events, request.proposeMemory)
    return {
      jobId: session.sessionId,
      ...(sdk.startTurn && request.initialInput && { initialInputSent: true }),
    }
  }

  private async openSession(definition: SessionDefinition, proxy: ProxyAccess | undefined) {
    try {
      return await this.deps.sdk.openSession(definition)
    } catch (error) {
      proxy?.revoke()
      throw error
    }
  }

  private async beginTurn(
    sessionId: string,
    request: StartJobRequest,
    stream: AbortController,
    proxy: ProxyAccess | undefined,
  ): Promise<AsyncIterable<ManagedAgentsEvent>> {
    const { sdk } = this.deps
    const prompt = request.initialInput
      ? [request.prompt, request.initialInput].join('\n\n')
      : request.prompt
    try {
      return sdk.startTurn
        ? await sdk.startTurn(sessionId, prompt, stream.signal)
        : sdk.events(sessionId)
    } catch (error) {
      stream.abort()
      proxy?.revoke()
      if (error instanceof PromptDeliveryUnknownError) {
        // An interrupt request cannot confirm the turn stopped, even if accepted.
        await sdk.closeSession(sessionId).catch(() => {})
      }
      throw error
    }
  }

  async sendInput(jobId: string, input: string): Promise<void> {
    const state = this.require(jobId)
    if (state.terminal) throw new Error(`job ${jobId} is not running`)
    try {
      await this.deps.sdk.sendEvent(state.sessionId, input)
    } catch (error) {
      // An HTTP refusal is definite; a lost answer may still have been accepted.
      if (error instanceof ManagedAgentsSessionError) throw error
      throw new InputDeliveryUnknownError({ cause: error })
    }
  }

  events(jobId: string): AsyncIterable<SandboxEvent> {
    return this.require(jobId).events
  }

  async stop(jobId: string): Promise<void> {
    const state = this.require(jobId)
    if (!state.terminal) state.stopping = true
    this.revoke(state)
    try {
      await this.closeOnce(state)
      if (!state.terminal) this.translate(jobId, state, { type: 'stopped' })
    } catch (error) {
      this.markTerminal(state, 'failed')
      throw error
    } finally {
      state.stream.abort()
      state.events.end()
    }
  }

  /** A mid-session tunnel drop fails the job (first terminal wins; a stop in flight wins over it). */
  private onDrop(state: JobState): void {
    if (state.terminal || state.stopping) return
    this.markTerminal(state, 'failed')
    state.events.end()
    void this.closeOnce(state).catch(() => undefined)
  }

  private revoke(state: JobState): void {
    if (state.revoked) return
    state.revoked = true
    state.proxy?.revoke()
  }

  /**
   * Continue a session from its history (never from this process's memory). Only events after
   * `cursor` act: output is relayed and tool calls answered, each tool once.
   */
  async resumeJob(request: ResumeRequest): Promise<ResumeOutcome> {
    const { sdk } = this.deps
    if (!sdk.readHistory) throw new Error('Managed Agents history is unavailable')
    const answered = new Set(request.answeredToolIds)
    const sleep = request.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
    for (;;) {
      const entries = await sdk.readHistory(request.sessionId)
      const pass = await this.resumePass(request, entries, answered)
      if (pass.status !== 'running') return pass
      if (request.shouldYield()) return { ...pass, status: 'yielded' }
      await sleep(request.pollMs ?? POLL_MS)
    }
  }

  private async resumePass(
    request: ResumeRequest,
    entries: readonly HistoryEntry[],
    answered: Set<string>,
  ): Promise<ResumeOutcome | (Omit<ResumeOutcome, 'status'> & { status: 'running' })> {
    const { cursor } = request
    const seen = cursor === undefined ? -1 : entries.findIndex(entry => entry.id === cursor)
    if (cursor !== undefined && seen < 0) throw new Error('Resume cursor not found in history')
    const outputs = entries.flatMap(({ event }) => (event?.type === 'output' ? [event.text] : []))
    let last = cursor
    for (const { id, event } of entries.slice(seen + 1)) {
      last = id
      if (event === null) continue
      if (event.type === 'output') await request.onOutput?.(event.text)
      if (event.type === 'memory-proposal') await this.answerTool(request, event, answered, id)
      const status = terminalStatus(event)
      if (status) return this.outcome(status, outputs, last, answered)
    }
    return this.outcome('running', outputs, last, answered)
  }

  private outcome(
    status: SandboxJobStatus | 'running',
    outputs: readonly string[],
    cursor: string | undefined,
    answered: ReadonlySet<string>,
  ) {
    return {
      status,
      output: outputs.join(''),
      ...(cursor !== undefined && { cursor }),
      answeredToolIds: [...answered],
    }
  }

  private async answerTool(
    request: ResumeRequest,
    call: Extract<ManagedAgentsEvent, { type: 'memory-proposal' }>,
    answered: Set<string>,
    entryId: string,
  ): Promise<void> {
    if (answered.has(call.id)) return
    const { sdk } = this.deps
    if (!request.proposeMemory) throw new Error('Memory tool is unavailable for this job')
    let receipt
    try {
      receipt = await request.proposeMemory(call.input)
    } catch (error) {
      await sdk.sendToolResult(request.sessionId, call.id, 'Channel publication failed.', true)
      throw error
    }
    await sdk.sendToolResult(request.sessionId, call.id, receipt)
    answered.add(call.id)
    await request.onCheckpoint?.({ cursor: entryId, answeredToolIds: [...answered] })
  }

  async result(jobId: string): Promise<SandboxResult> {
    const state = this.require(jobId)
    if (!state.terminal) throw new Error(`job ${jobId} has no result yet`)
    return {
      jobId,
      status: state.status ?? 'failed',
      output: state.outputs.join(''),
      ...(state.status === undefined && { disconnected: true }),
    }
  }

  /** Single consumer of the session stream: translation and ordering happen here. */
  private async pump(
    jobId: string,
    state: JobState,
    events: AsyncIterable<ManagedAgentsEvent>,
    propose?: ProposeMemory,
  ): Promise<void> {
    try {
      for await (const event of events) {
        if (state.terminal) break
        if (event.type === 'memory-proposal') {
          if (!propose) throw new Error('Memory tool is unavailable for this job')
          let receipt
          try {
            receipt = await propose(event.input)
          } catch (error) {
            await this.deps.sdk.sendToolResult(jobId, event.id, 'Channel publication failed.', true)
            throw error
          }
          await this.deps.sdk.sendToolResult(jobId, event.id, receipt)
        } else {
          this.translate(jobId, state, event)
        }
        if (state.terminal) break
      }
    } catch {
      // Transport loss and early EOF both leave the remote session uncertain.
    }
    // No terminal event: the remote status is unknown, so the result stays disconnected.
    state.terminal = true
    this.revoke(state)
    state.stream.abort()
    state.events.end()
  }

  /** Share an in-flight or acknowledged close with stream recovery. */
  private closeOnce(state: JobState): Promise<void> {
    state.close ??= this.deps.sdk.closeSession(state.sessionId).catch(error => {
      state.close = undefined
      throw error
    })
    return state.close
  }

  private translate(
    jobId: string,
    state: JobState,
    event: Exclude<ManagedAgentsEvent, { type: 'memory-proposal' }>,
  ): void {
    switch (event.type) {
      case 'started':
        return state.events.push({ type: 'started', jobId })
      case 'input-received':
        return state.events.push({ type: 'input-received', jobId, text: event.text })
      case 'output':
        state.outputs.push(event.text)
        return state.events.push({ type: 'output', jobId, text: event.text })
      case 'stopped':
        state.events.push({ type: 'stopped', jobId })
        return this.markTerminal(state, 'stopped')
      case 'completed':
        state.events.push({ type: 'completed', jobId })
        return this.markTerminal(state, 'completed')
      case 'failed':
        return this.markTerminal(state, 'failed')
    }
  }

  private markTerminal(state: JobState, status: SandboxJobStatus): void {
    if (state.terminal) return
    state.terminal = true
    state.status = status
    this.revoke(state)
  }

  private require(jobId: string): JobState {
    const state = this.jobs.get(jobId)
    if (state === undefined) throw new UnknownJobError(jobId)
    return state
  }
}

function terminalStatus(event: ManagedAgentsEvent): SandboxJobStatus | undefined {
  if (event.type === 'completed') return 'completed'
  if (event.type === 'stopped') return 'stopped'
  if (event.type === 'failed') return 'failed'
  return undefined
}
