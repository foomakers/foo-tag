import type {
  SandboxEvent,
  SandboxJob,
  SandboxJobStatus,
  SandboxProvider,
  SandboxResult,
  StartJobRequest,
} from '../sandbox-provider.js'
import { UnknownJobError } from '../sandbox-provider.js'
import type { ProxyAccess } from '../credential-proxy/session-provision.js'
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
  /** Per-job credential-proxy access (#55): endpoint + capability token only. */
  readonly provisionProxy?: () => ProxyAccess | Promise<ProxyAccess>
}

interface JobState {
  readonly sessionId: string
  readonly events: AsyncQueue<SandboxEvent>
  readonly outputs: string[]
  readonly proxy: ProxyAccess | undefined
  status: SandboxJobStatus | undefined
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
 * stream and never asks the provider for either (AC-4). No credential is placed
 * in the session (ADR-004); writes are the credential proxy's job (#55).
 */
export class ManagedAgentsSandboxProvider implements SandboxProvider {
  private readonly jobs = new Map<string, JobState>()

  constructor(private readonly deps: ManagedAgentsProviderDeps) {}

  async startJob(request: StartJobRequest): Promise<SandboxJob> {
    const mount = await this.deps.resolveMount(request.repo)
    const proxy = await this.deps.provisionProxy?.()
    const definition: SessionDefinition = {
      agent: { prompt: request.prompt, skills: mount.skills },
      environment: { repo: request.repo, commit: mount.commit },
      ...(proxy === undefined ? {} : { mcp: proxy.mcp }),
    }
    let session
    try {
      session = await this.deps.sdk.openSession(definition)
    } catch (error) {
      proxy?.revoke()
      throw error
    }
    const state: JobState = {
      sessionId: session.sessionId,
      events: new AsyncQueue<SandboxEvent>(),
      outputs: [],
      proxy,
      status: undefined,
      terminal: false,
      stopping: false,
      revoked: false,
    }
    this.jobs.set(session.sessionId, state)
    proxy?.onDrop?.(() => this.onDrop(state))
    void this.pump(session.sessionId, state)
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
    const state = this.require(jobId)
    if (!state.terminal) state.stopping = true
    this.revoke(state)
    await this.deps.sdk.closeSession(state.sessionId)
  }

  /** A mid-session tunnel drop fails the job (first terminal wins; a stop in flight wins over it). */
  private onDrop(state: JobState): void {
    if (state.terminal || state.stopping) return
    this.markTerminal(state, 'failed')
    state.events.end()
    void this.deps.sdk.closeSession(state.sessionId).catch(() => undefined)
  }

  private revoke(state: JobState): void {
    if (state.revoked) return
    state.revoked = true
    state.proxy?.revoke()
  }

  async result(jobId: string): Promise<SandboxResult> {
    const state = this.require(jobId)
    if (!state.terminal) throw new Error(`job ${jobId} has no result yet`)
    return { jobId, status: state.status ?? 'failed', output: state.outputs.join('') }
  }

  /** Single consumer of the session stream: translation and ordering happen here. */
  private async pump(jobId: string, state: JobState): Promise<void> {
    try {
      for await (const event of this.deps.sdk.events(state.sessionId)) {
        this.translate(jobId, state, event)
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

  private translate(jobId: string, state: JobState, event: ManagedAgentsEvent): void {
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
