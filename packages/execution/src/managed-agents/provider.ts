import type {
  SandboxEvent,
  SandboxJob,
  SandboxJobStatus,
  SandboxProvider,
  SandboxResult,
  StartJobRequest,
} from '../sandbox-provider.js'
import { memoryTool, type ProposeMemory } from '../propose-memory.js'
import {
  InputDeliveryUnknownError,
  PromptDeliveryUnknownError,
  UnknownJobError,
} from '../sandbox-provider.js'
import { ManagedAgentsSessionError } from './sdk.js'
import { AsyncQueue } from './async-queue.js'
import type { ManagedAgentsEvent, ManagedAgentsSdk, SessionDefinition } from './sdk.js'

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
}

interface JobState {
  readonly stream: AbortController
  readonly sessionId: string
  readonly events: AsyncQueue<SandboxEvent>
  readonly outputs: string[]
  status: SandboxJobStatus | undefined
  close: Promise<void> | undefined
  terminal: boolean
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
    const definition: SessionDefinition = {
      agent: {
        prompt: request.prompt,
        skills: mount.skills,
        ...(request.proposeMemory ? { tools: [{ type: 'custom', ...memoryTool }] } : {}),
      },
      environment: { repo: request.repo, commit: mount.commit },
    }
    const session = await this.deps.sdk.openSession(definition)
    const stream = new AbortController()
    const { sdk } = this.deps
    const prompt = request.initialInput
      ? [request.prompt, request.initialInput].join('\n\n')
      : request.prompt
    let events: AsyncIterable<ManagedAgentsEvent>
    try {
      events = sdk.startTurn
        ? await sdk.startTurn(session.sessionId, prompt, stream.signal)
        : sdk.events(session.sessionId)
    } catch (error) {
      stream.abort()
      if (error instanceof PromptDeliveryUnknownError) {
        // An interrupt request cannot confirm the turn stopped, even if accepted.
        await sdk.closeSession(session.sessionId).catch(() => {})
      }
      throw error
    }
    const state: JobState = {
      stream,
      sessionId: session.sessionId,
      events: new AsyncQueue<SandboxEvent>(),
      outputs: [],
      status: undefined,
      close: undefined,
      terminal: false,
    }
    this.jobs.set(session.sessionId, state)
    void this.pump(session.sessionId, state, events, request.proposeMemory)
    return {
      jobId: session.sessionId,
      ...(sdk.startTurn && request.initialInput && { initialInputSent: true }),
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
            await this.deps.sdk.sendToolResult(jobId, event.id, 'Slack publication failed.', true)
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
  }

  private require(jobId: string): JobState {
    const state = this.jobs.get(jobId)
    if (state === undefined) throw new UnknownJobError(jobId)
    return state
  }
}
