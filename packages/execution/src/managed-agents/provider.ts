import type {
  SandboxEvent,
  SandboxJob,
  SandboxJobStatus,
  SandboxProvider,
  SandboxResult,
  StartJobRequest,
} from '../sandbox-provider.js'
import { memoryTool, type ProposeMemory } from '../propose-memory.js'
import { UnknownJobError } from '../sandbox-provider.js'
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
  readonly sdk: ManagedAgentsSdk
  readonly resolveMount: MountResolver
}

interface JobState {
  readonly sessionId: string
  readonly events: AsyncQueue<SandboxEvent>
  readonly outputs: string[]
  status: SandboxJobStatus | undefined
  terminal: boolean
}

/**
 * The `managed-agents` sandbox provider (ADR-004): one Managed Agents session
 * per job, the agent + cloud environment opened with the beta header pinned, the
 * repository mounted at the recorded commit, repository skills loaded (AC-1).
 *
 * Job state, budget and triage stay in our service — this provider only runs the
 * agent: it derives status and coalesced output from the session's own event
 * stream and never asks the provider for either (AC-4). No credential is placed
 * in the session (ADR-004); writes are the credential proxy's job (#55).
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
    const state: JobState = {
      sessionId: session.sessionId,
      events: new AsyncQueue<SandboxEvent>(),
      outputs: [],
      status: undefined,
      terminal: false,
    }
    this.jobs.set(session.sessionId, state)
    void this.pump(session.sessionId, state, request.proposeMemory)
    return { jobId: session.sessionId }
  }

  async sendInput(jobId: string, input: string): Promise<void> {
    const state = this.require(jobId)
    if (state.terminal) throw new Error(`job ${jobId} is not running`)
    await this.deps.sdk.sendEvent(state.sessionId, input)
  }

  events(jobId: string): AsyncIterable<SandboxEvent> {
    return this.require(jobId).events
  }

  async stop(jobId: string): Promise<void> {
    await this.deps.sdk.closeSession(this.require(jobId).sessionId)
  }

  async result(jobId: string): Promise<SandboxResult> {
    const state = this.require(jobId)
    if (!state.terminal) throw new Error(`job ${jobId} has no result yet`)
    return { jobId, status: state.status ?? 'failed', output: state.outputs.join('') }
  }

  /** Single consumer of the session stream: translation and ordering happen here. */
  private async pump(jobId: string, state: JobState, propose?: ProposeMemory): Promise<void> {
    try {
      for await (const event of this.deps.sdk.events(state.sessionId)) {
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
      this.markTerminal(state, 'failed')
    } finally {
      // A stream that ends without a terminal event is a dropped session (edge case).
      this.markTerminal(state, 'failed')
      state.events.end()
    }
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
