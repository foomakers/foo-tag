import { randomUUID } from 'node:crypto'
import { resolveOperation } from '@learnn/integrity'
import type {
  KeepSandbox,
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
import {
  newPatchName,
  recoverPatchNotice,
  patchThread,
  readPatch,
  savePatch,
  type PatchNotice,
  type PatchService,
} from '../repository-workspace/save-patch.js'
import type { PluginSkill } from '../repository-workspace/skill-validator.js'
import type {
  CloudEnvironmentStore,
  RunCheckpoint,
  ThreadKey,
  UncertainWrite,
} from '@learnn/shared'
import type { ConnectorsFor, SandboxConnectors } from '../sandbox-connectors/bridge.js'
import {
  InputDeliveryUnknownError,
  PromptDeliveryUnknownError,
  SessionUnavailableError,
  UnknownJobError,
} from '../sandbox-provider.js'
import { ManagedAgentsSessionError } from './sdk.js'
import { cloudEnvironmentFor } from './cloud-environment.js'
import { restoreCommand } from './patch.js'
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

function setupCommands({ snapshot, patch }: StartJobRequest, body?: string) {
  const commands = patch && body ? [restoreCommand(patch.baseCommit, body)] : []
  if (snapshot?.network && snapshot.setupScript.trim())
    commands.push(...exportsFor(snapshot), `bash -e -o pipefail -c ${quoted(snapshot.setupScript)}`)
  return commands
}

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
  /** Names reserved by the pinned clone, including invalid repository skills. */
  readonly reservedSkillNames?: readonly string[] | undefined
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
    oneShot?: RunCheckpoint['oneShot']
    /** Set for a later run of the session: its own id, and the event before its first. */
    jobId?: string
    from?: string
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
  readonly patches?: PatchService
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
  /** Ledger identity across handovers, including later runs of the same session. */
  readonly runId?: string
  readonly sessionId: string
  /** Id of the last history event already consumed; absent on a first read. */
  readonly cursor?: string
  /** The event before the run's first, when the session had earlier runs. */
  readonly from?: string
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
  /** Every output of the run so far, not only what this invocation relayed. */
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
  /** The thread may continue the session after this run. */
  readonly keep: boolean
  /** The last event of the session's earlier runs. */
  readonly from?: string | undefined
  cursor?: string | undefined
  history?: { started: boolean }
  /** What its calls are answered with. */
  readonly tools: RunTools
  /** Base of the session, even when this job continues an earlier run. */
  readonly workspace?: { thread: ThreadKey; repo: string; commit: string | undefined }
  /** A later invocation continues the run and reports its uncertain writes. */
  yielded?: boolean
  /** Capture or notice delivery still needs reconciliation. */
  patchCapturePending?: true
}

type NewJob = Pick<JobState, 'sessionId' | 'tools'> & Partial<JobState>

function workspaceOf(request: StartJobRequest, commit?: string, previous?: JobState) {
  const thread = patchThread(request)
  if (!thread) return {}
  return {
    workspace: { thread, repo: request.repo, commit: commit ?? previous?.workspace?.commit },
  }
}

const newJob = (job: NewJob): JobState => ({
  ...{ stream: new AbortController(), events: new AsyncQueue<SandboxEvent>(), outputs: [] },
  ...{ proxy: undefined, status: undefined, close: undefined, keep: false },
  ...{ terminal: false, stopping: false, revoked: false },
  ...job,
})

/**
 * What the API answers for a session it no longer runs (archived, terminated, deleted). It does not
 * document which status goes with which; a request that is itself invalid fails again on the new one.
 */
const SESSION_REFUSED: readonly unknown[] = [400, 404, 409, 410]

/**
 * The `managed-agents` sandbox provider (ADR-004): one Managed Agents session
 * per sandbox, the agent + cloud environment opened with the beta header pinned, the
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
    const patch = request.patch && (await readPatch(this.deps.patches, request))
    const { keep } = request
    if (keep?.resume) return this.continueSession(request, keep.resume)
    return this.startNew(request, patch)
  }

  private async startNew(request: StartJobRequest, patch: string | undefined) {
    const mount = await this.mount(request)
    const definition = await this.define(request, mount, patch)
    const proxy = this.deps.continuation ? undefined : await this.deps.provisionProxy?.()
    const session = await this.openSession(
      { ...definition, ...(proxy && { mcp: proxy.mcp }) },
      proxy,
    )
    this.logNetwork(request, definition, session.sessionId)
    const cursor = await this.setup(session.sessionId, request, proxy, patch)
    const job = this.deps.continuation
      ? await this.startHistoryJob(request, session.sessionId, mount.commit, cursor)
      : await this.startStreamJob(request, session.sessionId, mount.commit, proxy)
    return request.keep || request.thread
      ? { ...job, restored: { state: 'new-sandbox' as const, commit: mount.commit } }
      : job
  }

  private async startStreamJob(
    request: StartJobRequest,
    sessionId: string,
    commit: string,
    proxy?: ProxyAccess,
  ): Promise<SandboxJob> {
    // The proxy token of the session ends with this run.
    const state = newJob({
      sessionId,
      tools: this.toolsOf(request),
      proxy,
      keep: !!request.keep && !proxy,
      ...workspaceOf(request, commit),
    })
    await this.stream(sessionId, state, firstPrompt(request))
    proxy?.onDrop?.(() => this.onDrop(state))
    return {
      jobId: sessionId,
      ...(this.deps.sdk.startTurn && request.initialInput && { initialInputSent: true }),
    }
  }

  /** Only plugin skills with a version of the pin are listed: never `latest`. */
  private async mount(request: StartJobRequest): Promise<SessionMount> {
    const mount = await this.deps.resolveMount(request.repo, request)
    const { plugins = [] } = mount
    const ready = plugins.filter(p => p.managed)
    const leftOut = plugins.filter(p => !p.managed)
    await checkPluginSkills(request, { ready, leftOut }, this.deps.onLeftOut)
    return { ...mount, commit: request.patch?.baseCommit ?? mount.commit, plugins: ready }
  }

  /** Sends the prompt and follows the turn it starts. */
  private async stream(jobId: string, state: JobState, prompt: string): Promise<void> {
    const events = await this.beginTurn(state, prompt)
    this.jobs.set(jobId, state)
    void this.pump(jobId, state, events)
  }

  private async define(
    request: StartJobRequest,
    mount: SessionMount,
    patch?: string,
  ): Promise<SessionDefinition> {
    const cloudId = await this.cloudEnvironment(request)
    const patchFileId = patch && (await this.deps.sdk.uploadPatch?.(patch))
    if (patch && !patchFileId) throw new ManagedAgentsSessionError('Patch upload unavailable')
    return {
      agent: agentOf(request, mount, await this.connectorTools(request)),
      environment: { repo: request.repo, commit: mount.commit, ...(cloudId && { cloudId }) },
      ...(patchFileId && { patchFileId }),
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

  private async setup(
    sessionId: string,
    request: StartJobRequest,
    proxy?: ProxyAccess,
    body?: string,
  ) {
    const commands = setupCommands(request, body)
    if (!commands.length) return
    const { sdk, continuation } = this.deps
    try {
      const cursor = await sdk.runSetup?.(sessionId, commands.join('\n'))
      if (cursor && !continuation?.shouldYield()) return cursor
    } catch {
      // Keep script text, provider output and any credentials out of startup errors.
    }
    proxy?.revoke()
    await sdk.closeSession(sessionId).catch(() => {})
    throw new ManagedAgentsSessionError('managed-agents setup failed or was not confirmed')
  }

  private async startHistoryJob(
    request: StartJobRequest,
    sessionId: string,
    commit: string,
    from?: string,
  ): Promise<SandboxJob> {
    await this.sendPrompt(sessionId, firstPrompt(request))
    const history = { started: false }
    this.jobs.set(
      sessionId,
      newJob({
        sessionId,
        tools: this.toolsOf(request),
        history,
        from,
        keep: !!request.keep,
        ...workspaceOf(request, commit),
      }),
    )
    return { jobId: sessionId, ...(request.initialInput && { initialInputSent: true }) }
  }

  private async sendPrompt(sessionId: string, prompt: string): Promise<void> {
    const { sdk } = this.deps
    try {
      await sdk.sendEvent(sessionId, prompt)
    } catch (error) {
      if (error instanceof ManagedAgentsSessionError) throw error
      // An interrupt request cannot confirm the turn stopped, even if accepted.
      await sdk.closeSession(sessionId).catch(() => {})
      throw new PromptDeliveryUnknownError('Prompt delivery unconfirmed', { cause: error })
    }
  }

  /** Another run of a session that is idle: its files, history and setup are already there. */
  private async continueSession(
    request: StartJobRequest,
    { sandboxId: sessionId, cursor: from, commit }: NonNullable<KeepSandbox['resume']>,
  ): Promise<SandboxJob> {
    const jobId = `${sessionId}-${randomUUID().slice(0, 8)}`
    const prompt = [request.prompt, request.initialInput].filter(Boolean).join('\n\n')
    const state = newJob({
      sessionId,
      tools: this.toolsOf(request),
      from,
      cursor: from,
      keep: true,
      ...workspaceOf(request, commit, this.jobs.get(sessionId)),
    })
    try {
      if (this.deps.continuation) {
        // The history starts with earlier runs: without their end this one cannot be told apart.
        if (from === undefined) throw new SessionUnavailableError()
        await this.sendPrompt(sessionId, prompt)
        state.history = { started: false }
        this.jobs.set(jobId, state)
      } else {
        if (!this.deps.sdk.startTurn) await this.sendPrompt(sessionId, prompt)
        await this.stream(jobId, state, prompt)
      }
    } catch (error) {
      const refused =
        error instanceof ManagedAgentsSessionError && SESSION_REFUSED.includes(error.reason)
      throw refused ? new SessionUnavailableError({ cause: error }) : error
    }
    return {
      jobId,
      restored: { state: 'same-session' },
      ...(request.initialInput && { initialInputSent: true }),
    }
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
    const run = runOf(jobId, state)
    try {
      const outcome = await this.follow({
        sessionId: state.sessionId,
        runId: `run-${jobId}`,
        ...(state.from !== undefined && { from: state.from, cursor: state.from }),
        answeredToolIds: c.answered?.(state.sessionId) ?? [],
        ...state.tools,
        onOutput: async text => void state.events.push({ type: 'output', jobId, text }),
        onCheckpoint: s => c.save({ ...run, ...s, yielded: false }),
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
    state.cursor = outcome.cursor
    if (status === 'yielded') {
      await this.deps.continuation?.save({
        ...runOf(jobId, state),
        answeredToolIds: outcome.answeredToolIds,
        yielded: true,
        progressText: outcome.output,
        ...(uncertain && { uncertain }),
        ...(outcome.cursor !== undefined && { cursor: outcome.cursor }),
      })
      state.yielded = true
      this.markTerminal(state, 'stopped')
    } else {
      await this.translate(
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
    { sessionId, stream, proxy }: JobState,
    prompt: string,
  ): Promise<AsyncIterable<ManagedAgentsEvent>> {
    const { sdk } = this.deps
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

  /** One teardown per remote session, including delivery on a different worker. */
  async captureChanges(sessionId: string, workspace: NonNullable<JobState['workspace']>) {
    const { sdk, patches } = this.deps
    if (!patches) return
    const { thread, repo, commit } = workspace
    const { integrity } = patches
    const callKey = JSON.stringify([
      'capture_patch',
      thread.teamId,
      thread.channelId,
      thread.threadTs,
      sessionId,
    ])
    const reservedName = newPatchName(repo, patches.now?.() ?? Date.now())
    const plan = await integrity
      .planCall({ runId: sessionId, type: 'capture_patch', callKey, input: { name: reservedName } })
      .catch(() => undefined)
    if (!plan) return patches.report(thread, { status: 'failed' })
    if (!plan.planned) {
      if (plan.state === 'verified' || plan.state === 'failed') return
      return retryNotice(patches, plan.id, workspace)
    }
    const outcome = await (async () => {
      if (!commit || !repo || !sdk.capturePatch) throw new Error('Patch unavailable')
      const patch = await sdk.capturePatch(sessionId, commit, patches.maxBytes)
      const outcome = await savePatch(patches, {
        ...thread,
        repo,
        baseCommit: commit,
        patch,
        runId: sessionId,
        name: reservedName,
      })
      if (outcome.status === 'failed') {
        const committed = await recoverPatchNotice(patches, reservedName, { thread, repo, commit })
        if (committed) return committed
      }
      return outcome
    })().catch(() => ({ status: 'failed' as const }))
    await settleCapture(patches, plan.id, thread, outcome)
  }

  async stop(jobId: string): Promise<void> {
    const state = this.require(jobId)
    if (!state.terminal) state.stopping = true
    this.revoke(state)
    try {
      await this.closeOnce(state)
      if (!state.terminal) await this.translate(jobId, state, { type: 'stopped' })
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
    const begin = indexAfter(entries, request.from)
    const start = Math.max(begin, indexAfter(entries, request.cursor))
    let last = request.cursor
    for (const [offset, { id, event }] of entries.slice(start).entries()) {
      if (event?.type === 'connector-call' && !answered.has(event.id) && request.shouldYield()) {
        // The next invocation makes this call and relays what follows it.
        return this.outcome('yielded', entries.slice(begin, start + offset), last, answered)
      }
      last = id
      if (event === null) continue
      await this.handleEntry(request, event, answered, id)
      const status = terminalStatus(event)
      if (status)
        return this.outcome(status, entries.slice(begin, start + offset + 1), last, answered)
    }
    return this.outcome('running', entries.slice(begin), last, answered)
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
    await this.answer(request.sessionId, event, request, request.runId)
    answered.add(event.id)
    await request.onCheckpoint?.({
      cursor: entryId,
      answeredToolIds: [...answered],
      ...(await uncertainOf(request)),
    })
  }

  /** Answers one tool call, of a live or a resumed run. */
  private async answer(
    sessionId: string,
    call: ToolCall,
    tools: RunTools,
    runId = `run-${sessionId}`,
  ): Promise<void> {
    if (call.type === 'memory-proposal') {
      return this.answerMemory(sessionId, call, tools.proposeMemory)
    }
    // A failed call is an error result: the agent reads it and the run goes on.
    const { ok, content } = (await tools.connectors?.call(runId, call.name, call.input)) ?? {
      ok: false,
      content: `tool ${call.name} is not available`,
    }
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
      ...(state.patchCapturePending && { patchCapturePending: true as const }),
      ...(state.yielded && { yielded: true as const }),
      ...(state.keep && state.status === 'completed' && { kept: keptAt(state.cursor) }),
      ...(!state.yielded && (await uncertainOf(state.tools))),
    }
  }

  /** Single consumer of the session stream: translation and ordering happen here. */
  private async pump(
    jobId: string,
    state: JobState,
    events: AsyncIterable<ManagedAgentsEvent>,
  ): Promise<void> {
    const { sessionId } = state
    try {
      for await (const event of events) {
        if (state.terminal) break
        if ('id' in event) await this.answer(sessionId, event, state.tools, `run-${jobId}`)
        else await this.translate(jobId, state, event)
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
    state.close ??= this.finishSession(state).catch(error => {
      state.close = undefined
      throw error
    })
    return state.close
  }

  private async finishSession({ sessionId, status, workspace }: JobState) {
    try {
      if (status !== 'completed' || !workspace) await this.interruptSession(sessionId)
    } catch (error) {
      if (workspace) await this.deps.patches?.report(workspace.thread, { status: 'failed' })
      throw error
    }
    if (workspace) await this.captureChanges(sessionId, workspace)
  }

  private async translate(
    jobId: string,
    state: JobState,
    event: Exclude<ManagedAgentsEvent, ToolCall>,
  ): Promise<void> {
    switch (event.type) {
      case 'started':
        return state.events.push({ type: 'started', jobId })
      case 'input-received':
        return state.events.push({ type: 'input-received', jobId, text: event.text })
      case 'output':
        state.outputs.push(event.text)
        return state.events.push({ type: 'output', jobId, text: event.text })
      case 'stopped':
      case 'completed':
      case 'failed':
        this.markTerminal(state, event.type)
        // Checkout failed before any work prompt. Never send a capture prompt either.
        if (event.type === 'failed' && event.beforeTurn) return
        await this.captureTerminal(state)
        if (event.type !== 'failed') state.events.push({ type: event.type, jobId })
    }
  }

  private async captureTerminal(state: JobState) {
    if (!state.workspace || !this.deps.patches || (state.keep && state.status === 'completed'))
      return
    const workspace = state.workspace
    // Retry durable capture bookkeeping/confirmed-unsent notices before completing the job.
    state.close ??= this.captureChanges(state.sessionId, workspace).catch(() =>
      this.captureChanges(state.sessionId, workspace),
    )
    try {
      await state.close
    } catch (error) {
      // The remote work turn was already terminal, but teardown is not. Do
      // not report normal completion or discard its recoverable capture.
      state.status = 'failed'
      state.patchCapturePending = true
      throw error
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

async function settleCapture(
  patches: PatchService,
  id: number,
  thread: ThreadKey,
  outcome: PatchNotice | { status: 'unchanged' },
) {
  const { integrity } = patches
  if (outcome.status === 'unchanged') {
    const settle = () => resolveOperation(integrity, id, 'verified')
    return settle().catch(settle)
  }
  // A failed notification must retry the same name, without another capture turn or PUT.
  const name = outcome.status === 'saved' ? outcome.name : undefined
  const settle = () => resolveOperation(integrity, id, 'started', name)
  if (outcome.status === 'failed') await settle().catch(settle)
  else await settle()
  await reportCapture(patches, id, thread, outcome)
}

async function retryNotice(
  patches: PatchService,
  id: number,
  { thread, repo, commit }: NonNullable<JobState['workspace']>,
) {
  const operation = await patches.integrity.getOperation(id)
  if (!operation || !commit) throw new Error('Patch capture unconfirmed')
  // The name was reserved before the capture. Recover the verified object even
  // if recording its outcome failed after the patch was committed.
  const name = operation.state === 'planned' ? operation.input['name'] : operation.detail
  const saved =
    typeof name === 'string' && (await recoverPatchNotice(patches, name, { thread, repo, commit }))
  if (operation.state === 'planned') {
    if (!saved) throw new Error('Patch capture unconfirmed')
    await resolveOperation(patches.integrity, id, 'started', saved.name)
  } else if (operation.state !== 'started') throw new Error('Patch capture unconfirmed')
  return reportCapture(patches, id, thread, saved || { status: 'failed' })
}

/** Claims a separate durable delivery, so a post followed by a failed capture-ledger
 * update is never posted again. An unknown send is not safe to replay. */
async function deliverNotice(
  patches: PatchService,
  id: number,
  thread: ThreadKey,
  outcome: PatchNotice,
) {
  const { integrity } = patches
  const operation = await integrity.getOperation(id)
  if (!operation) throw new Error('Patch capture unconfirmed')
  const delivery = await integrity.planCall({
    runId: operation.runId,
    type: 'patch_notice',
    callKey: JSON.stringify(['patch_notice', id]),
    input: outcome.status === 'saved' ? { name: outcome.name } : {},
  })
  if (!delivery.planned && delivery.state === 'succeeded') return
  if (!(await integrity.transitionOperation(delivery.id, { from: 'planned', to: 'in_flight' })))
    throw new Error('Patch notice delivery unconfirmed')
  try {
    await patches.report(thread, outcome)
  } catch (error) {
    const unsent = error instanceof Error && 'posted' in error && error.posted === false
    await integrity.transitionOperation(delivery.id, {
      from: 'in_flight',
      to: unsent ? 'planned' : 'uncertain',
    })
    throw error
  }
  const confirm = () =>
    integrity.transitionOperation(delivery.id, { from: 'in_flight', to: 'succeeded' })
  // Retry only the local acknowledgement, never the external post.
  await confirm().catch(confirm)
}

async function reportCapture(
  patches: PatchService,
  id: number,
  thread: ThreadKey,
  outcome: PatchNotice,
) {
  await deliverNotice(patches, id, thread, outcome)
  if (outcome.status === 'saved')
    await resolveOperation(patches.integrity, id, 'verified', outcome.name)
  else await resolveOperation(patches.integrity, id, 'failed')
}

const keptAt = (cursor: string | undefined) => (cursor === undefined ? {} : { cursor })

/** The run as its checkpoint names it: a session's first run goes by the session. */
const runOf = (jobId: string, { sessionId, from, keep, workspace }: JobState) => ({
  sessionId,
  ...(!keep &&
    workspace?.commit && { oneShot: { repo: workspace.repo, commit: workspace.commit } }),
  ...(from !== undefined && { jobId, from }),
})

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
