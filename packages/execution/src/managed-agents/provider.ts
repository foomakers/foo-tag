import type {
  RunRequester,
  SandboxEvent,
  SandboxJob,
  SandboxJobStatus,
  SandboxProvider,
  SandboxResult,
  StartJobRequest,
} from '../sandbox-provider.js'
import type { ProxyAccess } from '../credential-proxy/session-provision.js'
import { memoryTool, type ProposeMemory } from '../propose-memory.js'
import { checkPluginSkills, type ReportLeftOut } from '../repository-workspace/plugin-skills.js'
import type { PluginSkill } from '../repository-workspace/skill-validator.js'
import type { CloudEnvironmentStore, UncertainWrite } from '@learnn/shared'
import type { ConnectorsFor, SandboxConnectors } from '../sandbox-connectors/bridge.js'
import {
  InputDeliveryUnknownError,
  PromptDeliveryUnknownError,
  UnknownJobError,
} from '../sandbox-provider.js'
import { ManagedAgentsSessionError } from './sdk.js'
import { cloudEnvironmentFor } from './cloud-environment.js'
import { AsyncQueue } from './async-queue.js'
import type {
  AgentDefinition,
  CustomTool,
  HistoryEntry,
  ManagedAgentsEvent,
  ManagedAgentsSdk,
  SessionDefinition,
  ToolCall,
} from './sdk.js'

const builtinToolset = { type: 'agent_toolset_20260401' } as const

const quoted = (value: string) => `'${value.replaceAll("'", String.raw`'\''`)}'`

const exportsFor = (snapshot: StartJobRequest['snapshot']) =>
  (snapshot?.variables ?? []).map(v => `export ${v.name}=${quoted(v.value)}`)

/** Only legacy sessions still run their setup script as part of the work prompt. */
function setupStep({ snapshot }: StartJobRequest): string[] {
  const script = exportsFor(snapshot)
  if (!snapshot?.network && snapshot?.setupScript.trim()) script.push(snapshot.setupScript)
  if (!script.length) return []
  return [
    `First run this in the repository, and keep its variables set for every later command:\n\n${script.join('\n')}`,
  ]
}

const firstPrompt = (request: StartJobRequest) =>
  [
    ...setupStep(request),
    request.prompt,
    ...(request.initialInput ? [request.initialInput] : []),
  ].join('\n\n')

function agentOf(
  { prompt, proposeMemory, snapshot }: StartJobRequest,
  { skills, plugins = [] }: SessionMount,
  connectorTools: readonly CustomTool[],
): AgentDefinition {
  const memory = proposeMemory ? [{ type: 'custom' as const, ...memoryTool }] : []
  const custom = [...memory, ...connectorTools]
  return {
    prompt: snapshot?.network && snapshot.setupScript.trim() ? '' : prompt,
    skills,
    ...(plugins.length && { pluginSkills: plugins.flatMap(p => p.managed ?? []) }),
    ...(snapshot && {
      model: { id: snapshot.model, ...(snapshot.effort && { effort: snapshot.effort }) },
    }),
    ...(custom.length > 0 && { tools: [builtinToolset, ...custom] }),
  }
}

/** The mount spec for a repository: the recorded commit and the skills to load (AC-1). */
export interface SessionMount {
  readonly commit: string
  readonly skills: readonly string[]
  /** The skills of the plugins on in the channel. */
  readonly plugins?: readonly PluginSkill[] | undefined
}

/**
 * Resolves what a repository mounts as: the recorded commit the session runs
 * against and the repository skills loaded. Kept a seam so the commit is pinned
 * by our service (not the provider) — job state stays ours (AC-4, ADR-004).
 */
export type MountResolver = (repo: string, request?: StartJobRequest) => Promise<SessionMount>

/**
 * Continuation mode (serverless): no live stream and no credential proxy. A run is read from the
 * session's recorded history and may outlive the invocation: at the deadline it yields, saving
 * where it stands, and a later invocation resumes it (`resumeJob`).
 */
export interface Continuation {
  /** True once this invocation must hand the run over. */
  shouldYield(): boolean
  /** Tool calls already answered for the session, from the run's checkpoint. */
  answered?(sessionId: string): readonly string[]
  /** Persist where the run stands: on each answered tool call and when it yields. */
  save(state: {
    sessionId: string
    cursor?: string
    answeredToolIds: readonly string[]
    /** Writes left uncertain so far; absent without any. */
    uncertain?: readonly UncertainWrite[]
    /** Output relayed so far, kept for the next invocation's progress message. */
    progressText?: string
    /** The run handed over: a continuation must be scheduled. False for a mid-run progress save. */
    yielded: boolean
  }): Promise<void>
  readonly pollMs?: number
  readonly sleep?: (ms: number) => Promise<void>
}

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
  readonly onLeftOut?: ReportLeftOut | undefined
  readonly continuation?: Continuation
  /** Per-job credential-proxy access (#55): endpoint + capability token only. */
  readonly provisionProxy?: () => ProxyAccess | Promise<ProxyAccess>
  /** The Connectors a run may call; its calls are answered here, never through the proxy. */
  readonly connectors?: ConnectorsFor
  /** Without it, an environment with network rules is refused. */
  readonly cloud?: {
    readonly store: CloudEnvironmentStore
    readonly logger: { info(fields: object, message: string): void }
  }
}

/** What a run's tool calls are answered with. */
interface RunTools {
  readonly proposeMemory?: ProposeMemory
  readonly connectors?: SandboxConnectors | undefined
  /** What the run had left uncertain before `connectors` took over. */
  readonly uncertain?: readonly UncertainWrite[]
}

/** A run continued in a new invocation: where it stands and how to hand control back. */
export interface ResumeRequest {
  readonly sessionId: string
  /** Id of the last history event already consumed; absent on a first read. */
  readonly cursor?: string
  /** `custom_tool_use_id`s already answered; never answered again. */
  readonly answeredToolIds: readonly string[]
  readonly proposeMemory?: ProposeMemory
  /** Whose Connectors the run may call; absent ⇒ every Connector call is refused. */
  readonly requester?: RunRequester
  /** Writes the earlier invocations left uncertain. */
  readonly uncertain?: readonly UncertainWrite[]
  /** Output after the cursor, in order. */
  readonly onOutput?: (text: string) => Promise<void>
  /** After each answered tool call, so a crash resumes without repeating it. */
  readonly onCheckpoint?: (state: {
    cursor?: string
    answeredToolIds: readonly string[]
    uncertain?: readonly UncertainWrite[]
  }) => Promise<void>
  /** True once the invocation must hand over (the deadline guard). */
  readonly shouldYield: () => boolean
  readonly pollMs?: number
  readonly sleep?: (ms: number) => Promise<void>
}

export interface ResumeOutcome {
  /** `yielded`: the session still runs; continue from `cursor`. */
  readonly status: SandboxJobStatus | 'yielded'
  /** Every output of the session so far (`yielded`: up to `cursor`), not only what was relayed. */
  readonly output: string
  readonly cursor?: string
  readonly answeredToolIds: readonly string[]
  /** Writes of the whole run still uncertain; absent without any. */
  readonly uncertain?: readonly UncertainWrite[]
}

type Following = ResumeRequest & RunTools

const POLL_MS = 3000

/** The run's uncertain writes, as an optional field. */
async function uncertainOf({ connectors, uncertain: earlier = [] }: RunTools) {
  const uncertain = connectors ? await connectors.uncertain() : earlier
  return uncertain.length ? { uncertain } : {}
}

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
  /** Continuation mode: the events are produced from history on first read. */
  history?: { started: boolean; cursor?: string }
  /** What its calls are answered with. */
  readonly tools: RunTools
  /** A later invocation continues the run and reports its uncertain writes. */
  yielded?: boolean
}

/**
 * The `managed-agents` sandbox provider (ADR-004): one Managed Agents session
 * per job, the agent + cloud environment opened with the beta header pinned, the
 * repository mounted at the recorded commit, repository skills loaded (AC-1).
 *
 * Job state, budget and triage stay in our service — this provider only runs the
 * agent: it derives status and coalesced output from the session's own event
 * stream and never asks the provider for either (AC-4). Connector calls are
 * answered here through the gateway, separate from the repository read grant.
 */
export class ManagedAgentsSandboxProvider implements SandboxProvider {
  private readonly jobs = new Map<string, JobState>()

  constructor(private readonly deps: ManagedAgentsProviderDeps) {}

  async startJob(request: StartJobRequest): Promise<SandboxJob> {
    const definition = await this.define(request)
    const proxy = this.deps.continuation ? undefined : await this.deps.provisionProxy?.()
    const session = await this.openSession(
      { ...definition, ...(proxy === undefined ? {} : { mcp: proxy.mcp }) },
      proxy,
    )
    this.logNetwork(request, definition, session.sessionId)
    const cursor = await this.setup(session.sessionId, request, proxy)
    if (this.deps.continuation) return this.startHistoryJob(request, session.sessionId, cursor)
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
      tools: this.toolsOf(request),
    }
    this.jobs.set(session.sessionId, state)
    proxy?.onDrop?.(() => this.onDrop(state))
    void this.pump(session.sessionId, state, events)
    return {
      jobId: session.sessionId,
      ...(sdk.startTurn && request.initialInput && { initialInputSent: true }),
    }
  }

  /** Only plugin skills with a version of the pin are listed: never `latest`. */
  private async mount(request: StartJobRequest): Promise<SessionMount> {
    const mount = await this.deps.resolveMount(request.repo, request)
    const { plugins = [] } = mount
    const ready = plugins.filter(p => p.managed)
    const leftOut = plugins.filter(p => !p.managed)
    await checkPluginSkills(request, { ready, leftOut }, this.deps.onLeftOut)
    return { ...mount, plugins: ready }
  }

  private async setup(sessionId: string, { snapshot }: StartJobRequest, proxy?: ProxyAccess) {
    if (!snapshot?.network || !snapshot.setupScript.trim()) return
    const { sdk, continuation } = this.deps
    const command = [...exportsFor(snapshot), `bash -e -c ${quoted(snapshot.setupScript)}`].join(
      '\n',
    )
    try {
      const cursor = await sdk.runSetup?.(sessionId, command)
      if (cursor && !continuation?.shouldYield()) return cursor
    } catch {
      // Keep script text, provider output and any credentials out of startup errors.
    }
    proxy?.revoke()
    await sdk.closeSession(sessionId).catch(() => {})
    throw new ManagedAgentsSessionError('managed-agents setup failed or was not confirmed')
  }

  /** Deliver the prompt and start reading history after any setup turn. */
  private async startHistoryJob(
    request: StartJobRequest,
    sessionId: string,
    cursor?: string,
  ): Promise<SandboxJob> {
    const { sdk } = this.deps
    const prompt = firstPrompt(request)
    try {
      await sdk.sendEvent(sessionId, prompt)
    } catch (error) {
      // An interrupt request cannot confirm the turn stopped, even if accepted.
      await sdk.closeSession(sessionId).catch(() => {})
      throw error instanceof ManagedAgentsSessionError
        ? error
        : new PromptDeliveryUnknownError('Prompt delivery unconfirmed', { cause: error })
    }
    this.jobs.set(sessionId, {
      stream: new AbortController(),
      sessionId,
      events: new AsyncQueue<SandboxEvent>(),
      outputs: [],
      proxy: undefined,
      status: undefined,
      close: undefined,
      terminal: false,
      stopping: false,
      revoked: false,
      tools: this.toolsOf(request),
      history: { started: false, ...(cursor && { cursor }) },
    })
    return { jobId: sessionId, ...(request.initialInput && { initialInputSent: true }) }
  }

  private async define(request: StartJobRequest): Promise<SessionDefinition> {
    const mount = await this.mount(request)
    const cloudId = await this.cloudEnvironment(request)
    return {
      agent: agentOf(request, mount, await this.connectorTools(request)),
      environment: { repo: request.repo, commit: mount.commit, ...(cloudId && { cloudId }) },
    }
  }

  /** `undefined` without network rules: the configured cloud environment. */
  private async cloudEnvironment({ snapshot }: StartJobRequest): Promise<string | undefined> {
    if (!snapshot?.network) return undefined
    const { cloud, sdk } = this.deps
    const provisionEnvironment = sdk.provisionEnvironment?.bind(sdk)
    if (!cloud || !provisionEnvironment)
      throw new ManagedAgentsSessionError('this deployment cannot apply network rules')
    const { environmentId, network } = snapshot
    return cloudEnvironmentFor(
      { sdk: { provisionEnvironment }, store: cloud.store },
      { environmentId, network },
    )
  }

  /** Anthropic enforces the rules and reports no blocked call: this is the only record. */
  private logNetwork(
    { snapshot }: StartJobRequest,
    { environment: { cloudId } }: SessionDefinition,
    sessionId: string,
  ): void {
    if (!snapshot?.network) return
    const { environmentId, network } = snapshot
    this.deps.cloud?.logger.info(
      { event: 'sandbox.network.applied', sessionId, environmentId, cloudId, network },
      'network rules applied',
    )
  }

  private async connectorTools(request: StartJobRequest): Promise<CustomTool[]> {
    const tools = await this.toolsOf(request).connectors?.tools()
    return (tools ?? []).map(({ name, description, inputSchema }) => ({
      type: 'custom',
      name,
      // The API refuses an empty description.
      description: description || name,
      input_schema: inputSchema,
    }))
  }

  private toolsOf(
    request: Pick<ResumeRequest, 'proposeMemory' | 'requester' | 'uncertain'>,
  ): RunTools {
    const { proposeMemory, requester, uncertain } = request
    return {
      ...(proposeMemory && { proposeMemory }),
      connectors: requester && this.deps.connectors?.(requester, uncertain),
    }
  }

  /** Reads the run from history on behalf of `events`, translating the outcome. */
  private async driveHistory(jobId: string, state: JobState): Promise<void> {
    const c = this.deps.continuation
    if (!c || !state.history) return
    try {
      const outcome = await this.follow({
        sessionId: state.sessionId,
        ...(state.history.cursor && { cursor: state.history.cursor }),
        answeredToolIds: c.answered?.(state.sessionId) ?? [],
        ...state.tools,
        onOutput: async text => void state.events.push({ type: 'output', jobId, text }),
        onCheckpoint: s => c.save({ sessionId: state.sessionId, ...s, yielded: false }),
        shouldYield: () => c.shouldYield(),
        ...(c.pollMs !== undefined && { pollMs: c.pollMs }),
        ...(c.sleep && { sleep: c.sleep }),
      })
      state.outputs.push(outcome.output)
      await this.settleHistory(jobId, state, outcome)
    } catch {
      // History unreadable: the remote session is uncertain, so the result stays disconnected.
      state.terminal = true
    }
    state.events.end()
  }

  private async settleHistory(
    jobId: string,
    state: JobState,
    outcome: ResumeOutcome,
  ): Promise<void> {
    const { status, uncertain } = outcome
    if (status === 'yielded') {
      await this.deps.continuation?.save({
        sessionId: state.sessionId,
        answeredToolIds: outcome.answeredToolIds,
        yielded: true,
        progressText: outcome.output,
        ...(uncertain && { uncertain }),
        ...(outcome.cursor !== undefined && { cursor: outcome.cursor }),
      })
      state.yielded = true
      this.markTerminal(state, 'stopped')
    } else {
      this.translate(
        jobId,
        state,
        status === 'failed' ? { type: 'failed', reason: 'session failed' } : { type: status },
      )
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
    const prompt = firstPrompt(request)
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

  /** Whether this instance runs, or ran, the job. */
  has(jobId: string): boolean {
    return this.jobs.has(jobId)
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
    const state = this.require(jobId)
    if (state.history && !state.history.started) {
      state.history.started = true
      void this.driveHistory(jobId, state)
    }
    return state.events
  }

  /** Interrupts a session by id, for a run this process holds no job for (a continuation). */
  async interruptSession(sessionId: string): Promise<void> {
    await this.deps.sdk.closeSession(sessionId)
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
    return this.follow({ ...request, ...this.toolsOf(request) })
  }

  private async follow(request: Following): Promise<ResumeOutcome> {
    const { sdk } = this.deps
    if (!sdk.readHistory) throw new Error('Managed Agents history is unavailable')
    const answered = new Set(request.answeredToolIds)
    const sleep = request.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
    let current = request
    for (;;) {
      const entries = await sdk.readHistory(request.sessionId)
      const pass = await this.resumePass(current, entries, answered)
      const uncertain = await uncertainOf(request)
      if (pass.status !== 'running') return { ...pass, ...uncertain }
      if (pass.cursor !== undefined) current = { ...current, cursor: pass.cursor }
      if (request.shouldYield()) return { ...pass, ...uncertain, status: 'yielded' }
      await sleep(request.pollMs ?? POLL_MS)
    }
  }

  private async resumePass(
    request: Following,
    entries: readonly HistoryEntry[],
    answered: Set<string>,
  ): Promise<ResumeOutcome | (Omit<ResumeOutcome, 'status'> & { status: 'running' })> {
    const start = indexAfter(entries, request.cursor)
    // Resuming a task must not include the separate setup turn in the result.
    const from = entries.findIndex((e, i) => i < start && e.event?.type === 'completed') + 1
    let last = request.cursor
    for (const [offset, { id, event }] of entries.slice(start).entries()) {
      if (event?.type === 'connector-call' && !answered.has(event.id) && request.shouldYield()) {
        // The next invocation makes this call and relays what follows it.
        return this.outcome('yielded', entries.slice(from, start + offset), last, answered)
      }
      last = id
      if (event === null) continue
      await this.handleEntry(request, event, answered, id)
      const status = terminalStatus(event)
      if (status) return this.outcome(status, entries.slice(from), last, answered)
    }
    return this.outcome('running', entries.slice(from), last, answered)
  }

  private outcome<S extends ResumeOutcome['status'] | 'running'>(
    status: S,
    entries: readonly HistoryEntry[],
    cursor: string | undefined,
    answered: ReadonlySet<string>,
  ) {
    return {
      status,
      output: entries.map(({ event }) => (event?.type === 'output' ? event.text : '')).join(''),
      ...(cursor !== undefined && { cursor }),
      answeredToolIds: [...answered],
    }
  }

  private async handleEntry(
    request: Following,
    event: ManagedAgentsEvent,
    answered: Set<string>,
    entryId: string,
  ): Promise<void> {
    if (event.type === 'output') await request.onOutput?.(event.text)
    if (!('id' in event) || answered.has(event.id)) return
    await this.answer(request.sessionId, event, request)
    answered.add(event.id)
    await request.onCheckpoint?.({
      cursor: entryId,
      answeredToolIds: [...answered],
      ...(await uncertainOf(request)),
    })
  }

  /** Answers one tool call, of a live or a resumed run. */
  private async answer(sessionId: string, call: ToolCall, tools: RunTools): Promise<void> {
    if (call.type === 'memory-proposal') {
      return this.answerMemory(sessionId, call, tools.proposeMemory)
    }
    // A failed call is an error result: the agent reads it and the run goes on.
    const { ok, content } = (await tools.connectors?.call(
      `run-${sessionId}`,
      call.name,
      call.input,
    )) ?? { ok: false, content: `tool ${call.name} is not available` }
    await this.deps.sdk.sendToolResult(sessionId, call.id, content, !ok)
  }

  private async answerMemory(
    sessionId: string,
    call: ToolCall,
    propose: ProposeMemory | undefined,
  ): Promise<void> {
    const { sdk } = this.deps
    if (!propose) throw new Error('Memory tool is unavailable for this job')
    let receipt
    try {
      receipt = await propose(call.input)
    } catch (error) {
      await sdk.sendToolResult(sessionId, call.id, 'Channel publication failed.', true)
      throw error
    }
    await sdk.sendToolResult(sessionId, call.id, receipt)
  }

  async result(jobId: string): Promise<SandboxResult> {
    const state = this.require(jobId)
    if (!state.terminal) throw new Error(`job ${jobId} has no result yet`)
    return {
      jobId,
      status: state.status ?? 'failed',
      output: state.outputs.join(''),
      ...(state.status === undefined && { disconnected: true }),
      ...(!state.yielded && (await uncertainOf(state.tools))),
    }
  }

  /** Single consumer of the session stream: translation and ordering happen here. */
  private async pump(
    jobId: string,
    state: JobState,
    events: AsyncIterable<ManagedAgentsEvent>,
  ): Promise<void> {
    try {
      for await (const event of events) {
        if (state.terminal) break
        if ('id' in event) await this.answer(jobId, event, state.tools)
        else this.translate(jobId, state, event)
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
    event: Exclude<ManagedAgentsEvent, ToolCall>,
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

function indexAfter(entries: readonly HistoryEntry[], cursor: string | undefined): number {
  if (cursor === undefined) return 0
  const seen = entries.findIndex(entry => entry.id === cursor)
  if (seen < 0) throw new Error('Resume cursor not found in history')
  return seen + 1
}

function terminalStatus(event: ManagedAgentsEvent): SandboxJobStatus | undefined {
  if (event.type === 'completed') return 'completed'
  if (event.type === 'stopped') return 'stopped'
  if (event.type === 'failed') return 'failed'
  return undefined
}
