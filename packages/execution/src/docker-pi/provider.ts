import { randomUUID } from 'node:crypto'
import { chmod, readdir, rm } from 'node:fs/promises'
import { constants } from 'node:os'
import { join } from 'node:path'
import { createLogger, type AgentStore, type Logger } from '@learnn/shared'
import { dockerAgents } from '../agents/catalogue.js'
import { isClaudeCodeActive } from '../agents/install.js'
import { AsyncQueue } from '../managed-agents/async-queue.js'
import type { EgressLease, RunEgressProxy } from '../egress-proxy/socket.js'
import type { MountResolver, SessionMount } from '../managed-agents/provider.js'
import { modelCommand } from '../model-proxy/command.js'
import type { ModelLease, RunGeneration, RunModelProxy } from '../model-proxy/run.js'
import type {
  KeepSandbox,
  SandboxEvent,
  SandboxJob,
  SandboxJobStatus,
  SandboxProvider,
  SandboxResult,
  StartJobRequest,
} from '../sandbox-provider.js'
import type { ConnectorLease, RunConnectorProxy } from '../sandbox-connectors/socket.js'
import { UnknownJobError } from '../sandbox-provider.js'
import {
  FailClosedError,
  ISOLATION_PROFILE,
  type ContainerSpec,
  type DockerLifecycle,
  type RpcStdio,
} from './docker-lifecycle.js'
import { checkPluginSkills, type ReportLeftOut } from '../repository-workspace/plugin-skills.js'
import { applyPatch } from '../repository-workspace/patch.js'
import { readPatch, type PatchService } from '../repository-workspace/save-patch.js'
import { SKILL_MANIFEST } from '../repository-workspace/skill-loader.js'
import { settleWorkspace } from '../repository-workspace/settle-workspace.js'
import { ClaudeCodeAdapter } from './claude-code.js'
import { preparePatch } from './patch.js'
import { PiRpcAdapter } from './pi-rpc-adapter.js'
import { pluginSkillPath, type CopyPlugins } from './plugin-copy.js'

/** Checks the repository out at the service-recorded commit; returns a per-job host dir the provider removes when the job ends. */
export type PrepareWorkspace = (repo: string, commit: string) => Promise<string>

type LeaseLogger = Pick<Logger, 'error'>

export interface DockerPiProviderDeps {
  readonly lifecycle: DockerLifecycle
  /** Commit and skills are pinned by our service, never by the container. */
  readonly resolveMount: MountResolver
  readonly prepareWorkspace: PrepareWorkspace
  /** Copies the channel's plugin skills to a per-job host dir. */
  readonly copyPlugins?: CopyPlugins
  readonly onLeftOut?: ReportLeftOut | undefined
  readonly image: string
  readonly agents?: Pick<AgentStore, 'getAgent'>
  readonly modelProxy: RunModelProxy
  readonly logger?: LeaseLogger
  /** Fills the credential role with the job's Connector socket. */
  readonly connectorProxy: RunConnectorProxy
  readonly egressProxy: RunEgressProxy
  /** How long `stop` waits for pi to settle the abort before forcing teardown. */
  readonly stopTimeoutMs?: number
  /** Saves the job output; the workspace is removed only once every output is verified as saved. */
  readonly settle?: (jobId: string, output: string) => Promise<{ readonly verified: boolean }>
  /** Save local changes once, when the sandbox itself is removed. */
  readonly patches?: PatchService
  /** Containers at once, running or kept: a start at the cap stops the one kept for longest. */
  readonly maxSandboxes?: number
  /** A kept sandbox was stopped: its time elapsed, the cap needed its place, or `stop`. */
  readonly onStopped?: (key: string, sandboxId: string) => void
}

const MAX_SANDBOXES = 4

type Lease = ReturnType<typeof bindSockets>

/** A container with its working tree. One job at a time runs in it. */
interface Box {
  readonly id: string
  readonly keep: KeepSandbox | undefined
  readonly spec: Omit<ContainerSpec, 'command'>
  readonly ownSkills: readonly string[]
  readonly reservedSkillNames: SessionMount['reservedSkillNames']
  readonly snapshot: StartJobRequest['snapshot']
  readonly dispose: () => Promise<void>
  readonly patch: Awaited<ReturnType<typeof preparePatch>>
  /** Of the latest job. */
  lease: Lease
  /** An output of its jobs is saved nowhere else. */
  unsaved: boolean
}

interface Kept {
  readonly box: Box
  readonly timer: ReturnType<typeof setTimeout>
}

interface JobState {
  readonly box: Box
  readonly uncertain: ConnectorLease['uncertain']
  readonly adapter: PiRpcAdapter | ClaudeCodeAdapter
  readonly events: AsyncQueue<SandboxEvent>
  readonly outputs: string[]
  result?: Promise<SandboxResult>
  stopping: boolean
  done: Promise<void>
}

const standalone = ({
  requester: _requester,
  keep: _keep,
  ...job
}: StartJobRequest): StartJobRequest => job

async function launchFor({ agents, image }: DockerPiProviderDeps, request: StartJobRequest) {
  const { snapshot } = request
  if (!snapshot || snapshot.agent === 'pi') return { image, request, pi: true }
  if (snapshot.agent !== 'claude-code' || !agents || !(await isClaudeCodeActive(agents)))
    throw new Error('Docker agent unavailable')
  return { image: dockerAgents[snapshot.agent].image, request: standalone(request), pi: false }
}

/** Both Docker agents share isolation and accounting. Only pi can reuse a container. */
export class DockerPiSandboxProvider implements SandboxProvider {
  private readonly jobs = new Map<string, JobState>()
  /** Kept sandboxes by thread, the one idle for longest first. */
  private readonly waiting = new Map<string, Kept>()
  /** Containers that exist or are being created. */
  private boxes = 0
  private readonly logger: LeaseLogger

  constructor(private readonly deps: DockerPiProviderDeps) {
    this.logger = deps.logger ?? createLogger()
  }

  async startJob(input: StartJobRequest): Promise<SandboxJob> {
    const patch = input.patch && (await readPatch(this.deps.patches, input))
    const { image, request, pi } = await launchFor(this.deps, input)
    const { keep } = request
    const continued = keep && (await this.continueKept(keep, request))
    if (continued) return { ...continued, restored: { state: 'same-sandbox' } }
    await this.makeRoom()
    const mount = await this.deps
      .resolveMount(request.repo, pi ? request : undefined)
      .catch(this.leaveRoom)
    const commit = request.patch?.baseCommit ?? mount.commit
    const pinned = { ...mount, commit, ...(!pi && { plugins: [] }) }
    const { box, stdio } = await this.createBox(request, pinned, image, patch).catch(this.leaveRoom)
    const job = await this.run(box, box.id, stdio, request.prompt).catch(async (e: unknown) => {
      await this.remove(box)
      throw e
    })
    return input.keep ? { ...job, restored: { state: 'new-sandbox', commit } } : job
  }

  /** The sandboxes waiting for their thread's next run. */
  get kept(): number {
    return this.waiting.size
  }

  async stopKept(): Promise<void> {
    await Promise.all([...this.waiting.keys()].map(key => this.stopWaiting(key)))
  }

  /** The next run of a kept sandbox; undefined when the thread needs a new one. */
  private async continueKept(
    keep: KeepSandbox,
    request: StartJobRequest,
  ): Promise<SandboxJob | undefined> {
    const { key, resume } = keep
    const box = this.waiting.get(key)?.box
    if (!box) return undefined
    if (request.patch) throw new Error('Sandbox busy')
    if (box.id !== resume?.sandboxId) {
      await this.stopWaiting(key)
      return undefined
    }
    // A model that cannot be served is not the sandbox's fault: it keeps waiting.
    const { socket } = box.lease.model
    const modelLease = await this.deps.modelProxy.open(request.snapshot, socket).catch(error => {
      if (this.waiting.get(key)?.box === box) throw error
    })
    if (!modelLease || this.waiting.get(key)?.box !== box) return undefined
    this.take(key)
    const jobId = `${box.id}-${randomUUID().slice(0, 8)}`
    try {
      box.lease = await this.openLeases(request, modelLease, box.lease)
      const skills = await this.refreshPlugins(box, request)
      const stdio = await this.restart(box, jobId, skills)
      return await this.run(box, jobId, stdio, request.prompt)
    } catch {
      this.logger.error({ event: 'sandbox.restart.failed', jobId }, 'kept sandbox replaced')
      await this.remove(box)
      return undefined
    }
  }

  /** The clone stays pinned, but plugin grants and versions are read for each run. */
  private async refreshPlugins(box: Box, request: StartJobRequest) {
    const { pluginsDir } = box.spec
    if (!pluginsDir) return box.ownSkills
    const mount = await this.deps.resolveMount(request.repo, request)
    const pinned = { ...mount, reservedSkillNames: box.reservedSkillNames }
    const plugins = await this.mountPlugins(request, pinned, pluginsDir)
    return [...box.ownSkills, ...plugins.skills]
  }

  /** A new pi and new capabilities on the same sockets, without repeating setup. */
  private async restart(box: Box, jobId: string, skills: readonly string[]): Promise<RpcStdio> {
    const variables = box.snapshot?.variables ?? []
    // The setup script has already run: its effects are still in the container.
    const command = modelCommand(box.lease.model, skills, { variables }, box.lease)
    const activate = () => box.lease.activate(jobId)
    const { lifecycle } = this.deps
    return (await lifecycle.restart(box.id, { ...box.spec, command }, activate)).stdio
  }

  private async createBox(
    request: StartJobRequest,
    mount: SessionMount,
    image: string,
    restore?: string,
  ) {
    const { keep, snapshot } = request
    const plugins = await this.mountPlugins(request, mount)
    const workspaceDir = await this.prepare(request, mount, plugins.dispose)
    const dispose = () => disposeWorkspace(workspaceDir)
    const ownSkills = mount.skills.map(skill => `${ISOLATION_PROFILE.workspaceMount}/${skill}`)
    let lease: Lease | undefined
    let patch: Box['patch']
    try {
      if (restore) await applyPatch(workspaceDir, restore)
      patch = await preparePatch(this.deps.patches, request, workspaceDir, mount.commit)
      const model = await this.deps.modelProxy.open(snapshot)
      lease = await this.openLeases(request, model)
      const sockets = [
        lease.connectors.socket,
        model.socket,
        ...(lease.egress ? [lease.egress.socket] : []),
      ]
      const spec = {
        image,
        workspaceDir,
        pluginsDir: plugins.dir,
        sockets,
        startup: 'ipc' as const,
      }
      const command = modelCommand(model, [...ownSkills, ...plugins.skills], snapshot, lease)
      const { id, stdio } = await this.deps.lifecycle.start({ ...spec, command }, lease.activate)
      const box: Box = {
        id,
        keep,
        spec,
        ownSkills,
        reservedSkillNames: mount.reservedSkillNames,
        snapshot,
        dispose,
        patch,
        lease,
        unsaved: false,
      }
      return { box, stdio }
    } catch (e) {
      await Promise.all([lease?.close(), dispose(), plugins.dispose(), patch?.dispose()])
      throw e
    }
  }

  private async openLeases(request: StartJobRequest, model: ModelLease, previous?: Lease) {
    const bound = bindLease(model, this.logger, request)
    const { connectorProxy, egressProxy } = this.deps
    const network = request.snapshot?.agent === 'pi' ? request.snapshot.network : undefined
    let connectors: ConnectorLease | undefined
    try {
      connectors = previous
        ? await connectorProxy.open(request.requester, previous.connectors.socket)
        : await connectorProxy.open(request.requester)
      // The mount and the rules belong to the container. Only the run identity changes.
      const egress = previous
        ? previous.egress
        : network && (await openEgress(egressProxy, network))
      return bindSockets(bound, connectors, egress, this.logger)
    } catch (e) {
      await Promise.all([bound.close(), connectors?.close()])
      throw e
    }
  }

  private async run(box: Box, jobId: string, stdio: RpcStdio, prompt: string): Promise<SandboxJob> {
    const Adapter = box.snapshot?.agent === 'claude-code' ? ClaudeCodeAdapter : PiRpcAdapter
    const state: JobState = {
      box,
      uncertain: box.lease.connectors.uncertain,
      adapter: new Adapter(stdio),
      events: new AsyncQueue<SandboxEvent>(),
      outputs: [],
      stopping: false,
      done: Promise.resolve(),
    }
    try {
      state.events.push({ type: 'started', jobId })
      state.adapter.prompt(prompt)
      state.events.push({ type: 'input-received', jobId, text: prompt })
    } catch (e) {
      closeQuietly(state.adapter)
      throw e
    }
    this.jobs.set(jobId, state)
    state.done = this.pump(jobId, state)
    return { jobId }
  }

  private async prepare(
    { repo }: StartJobRequest,
    { commit }: SessionMount,
    onFailure: () => Promise<void>,
  ): Promise<string> {
    try {
      return await this.deps.prepareWorkspace(repo, commit)
    } catch (e) {
      await onFailure()
      throw e
    }
  }

  /** A kept container must also accept plugins enabled after its first start. */
  private async pluginFiles(
    plugins: NonNullable<SessionMount['plugins']>,
    keep: boolean,
    mounted?: string,
  ) {
    if (this.deps.copyPlugins && (plugins.length || (keep && !mounted)))
      return this.deps.copyPlugins(plugins, mounted)
    return { dir: mounted, ready: [], leftOut: plugins }
  }

  /** The channel's plugin skills on this host, and where the container finds them. */
  private async mountPlugins(
    request: StartJobRequest,
    { plugins = [], reservedSkillNames }: SessionMount,
    mounted?: string,
  ) {
    const keep = mounted !== undefined || !!request.keep?.minutes
    const allowed = plugins.filter(skill => !reservedSkillNames?.includes(skill.name))
    const { dir, ready, leftOut } = await this.pluginFiles(allowed, keep, mounted)
    const dispose = async () => {
      if (dir) await disposeWorkspace(dir)
    }
    try {
      await checkPluginSkills(request, { ready, leftOut }, this.deps.onLeftOut)
    } catch (e) {
      await dispose()
      throw e
    }
    const { pluginsMount } = ISOLATION_PROFILE
    const skills = ready.map(s => `${pluginsMount}/${pluginSkillPath(s)}/${SKILL_MANIFEST}`)
    if (!keep && !ready.length) {
      await dispose()
      return { dir: undefined, skills, dispose }
    }
    return { dir, skills, dispose }
  }

  /** Whether this instance runs, or ran, the job. */
  has(jobId: string): boolean {
    return this.jobs.has(jobId)
  }

  async sendInput(jobId: string, input: string): Promise<void> {
    const state = this.require(jobId)
    if (state.result || state.stopping) throw new Error(`job ${jobId} is not running`)
    state.adapter.prompt(input)
    state.events.push({ type: 'input-received', jobId, text: input })
  }

  events(jobId: string): AsyncIterable<SandboxEvent> {
    return this.require(jobId).events
  }

  async stop(jobId: string): Promise<void> {
    const state = this.require(jobId)
    const key = state.box.keep?.key
    if (key !== undefined && this.waiting.get(key)?.box === state.box) return this.stopWaiting(key)
    if (state.result || state.stopping) throw new Error(`job ${jobId} is not running`)
    state.stopping = true
    void state.box.lease.close()
    try {
      state.adapter.abort()
    } catch {
      // pi already gone: the forced path below finishes the job
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      state.done,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, this.deps.stopTimeoutMs ?? 5000)
      }),
    ])
    clearTimeout(timer)
    await this.finish(jobId, state, 'stopped')
  }

  async result(jobId: string): Promise<SandboxResult> {
    const state = this.require(jobId)
    if (!state.result) throw new Error(`job ${jobId} has no result yet`)
    const [result, uncertain] = [await state.result, await state.uncertain()]
    return uncertain.length ? { ...result, uncertain } : result
  }

  /** Single consumer of pi's stream: translation and ordering happen here. */
  private async pump(jobId: string, state: JobState): Promise<void> {
    let status: SandboxJobStatus = 'failed'
    try {
      for await (const outcome of state.adapter.events()) {
        if (state.result) break
        if (outcome.type !== 'output') {
          if (outcome.type === 'settled' && !outcome.aborted) status = 'completed'
          break
        }
        state.outputs.push(outcome.text)
        state.events.push({ type: 'output', jobId, text: outcome.text })
      }
    } catch {
      status = 'failed'
    }
    await this.finish(jobId, state, state.stopping ? 'stopped' : status)
  }

  /** A forced stop and the stream share teardown. Completion releases a scheduler slot. */
  private finish(jobId: string, state: JobState, status: SandboxJobStatus): Promise<SandboxResult> {
    state.result ??= this.end(jobId, state, status).then(kept => {
      if (status === 'stopped' || status === 'completed') state.events.push({ type: status, jobId })
      state.events.end()
      return { jobId, status, output: state.outputs.join(''), ...(kept && { kept: {} }) }
    })
    return state.result
  }

  /** Ends the job; true when its sandbox is kept. */
  private async end(jobId: string, state: JobState, status: SandboxJobStatus): Promise<boolean> {
    const { box, adapter } = state
    closeQuietly(adapter)
    const idle = canContinue(state, status) && (await this.quiesce(box))
    if (!idle) await this.deps.lifecycle.stop(box.id)
    const [saved] = await Promise.all([
      this.save(jobId, state),
      idle ? undefined : box.lease.close(),
    ])
    if (!saved) box.unsaved = true
    if (idle && box.keep) this.wait(box, box.keep)
    else await this.remove(box)
    return idle
  }

  /** No process and no capability is left; false when that cannot be confirmed. */
  private async quiesce(box: Box): Promise<boolean> {
    await box.lease.release()
    try {
      await this.deps.lifecycle.quiesce(box.id)
      const dir = box.spec.pluginsDir
      if (dir) {
        for (const entry of await readdir(dir))
          await rm(join(dir, entry), { recursive: true, force: true })
      }
      return true
    } catch {
      return false
    }
  }

  /** Whether the output is safe without the workspace; without a saver nothing is lost. */
  private async save(jobId: string, state: JobState): Promise<boolean> {
    const { settle } = this.deps
    if (!settle) return true
    const save = settle(jobId, state.outputs.join(''))
    return (await save.catch(() => ({ verified: false }))).verified
  }

  private wait(box: Box, { key, minutes }: KeepSandbox): void {
    if (this.waiting.has(key)) void this.stopWaiting(key)
    const timer = setTimeout(() => void this.stopWaiting(key), minutes * 60_000)
    timer.unref()
    this.waiting.set(key, { box, timer })
  }

  private take(key: string): Box | undefined {
    const kept = this.waiting.get(key)
    clearTimeout(kept?.timer)
    this.waiting.delete(key)
    return kept?.box
  }

  async stopWaiting(key: string): Promise<void> {
    const box = this.take(key)
    if (!box) return
    await this.remove(box)
    this.deps.onStopped?.(key, box.id)
  }

  /** Counts the container about to be created. */
  private async makeRoom(): Promise<void> {
    const max = this.deps.maxSandboxes ?? MAX_SANDBOXES
    for (const key of this.waiting.keys()) {
      if (this.boxes < max) break
      await this.stopWaiting(key)
    }
    this.boxes++
  }

  private readonly leaveRoom = (error: unknown): never => {
    this.boxes--
    throw error
  }

  private async remove(box: Box): Promise<void> {
    try {
      await this.deps.lifecycle.stop(box.id)
    } finally {
      this.boxes--
      await Promise.all([
        box.lease.close(),
        box.spec.pluginsDir && disposeWorkspace(box.spec.pluginsDir),
        this.settle(box),
      ])
    }
  }

  private async settle({ id, patch, unsaved, dispose }: Box): Promise<void> {
    const saved = await patch?.save(id).catch(() => {
      this.logger.error({ event: 'sandbox.patch.report.failed', jobId: id }, 'patch report failed')
      return false
    })
    await patch?.dispose()
    await settleWorkspace({ verified: !unsaved && saved !== false }, dispose)
  }

  private require(jobId: string): JobState {
    const state = this.jobs.get(jobId)
    if (state === undefined) throw new UnknownJobError(jobId)
    return state
  }
}

/** Without an answer from pi its setup may have failed: the next run needs a new sandbox. */
const canContinue = ({ box, adapter }: JobState, status: SandboxJobStatus): boolean =>
  !!box.keep?.minutes && status !== 'stopped' && adapter instanceof PiRpcAdapter && adapter.started

/** A broken stdio pipe must not prevent container removal. */
function closeQuietly(adapter: JobState['adapter']): void {
  try {
    adapter.close()
  } catch {
    // The container goes, or its processes are ended, anyway.
  }
}

/** A close that never rejects, runs once and reports only a known errno code. */
function reportedClose(
  lease: { close(keepSocket?: boolean): Promise<void> },
  report: (errorCode: string) => void,
) {
  let closing: Promise<void> | undefined
  async function close(keepSocket?: boolean) {
    try {
      await lease.close(keepSocket)
    } catch (error) {
      // Messages, paths and custom error fields may contain credentials.
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      report(typeof code === 'string' && Object.hasOwn(constants.errno, code) ? code : 'UNKNOWN')
    }
  }
  return (keepSocket = false) => (keepSocket ? close(true) : (closing ??= close()))
}

function bindLease(
  lease: ModelLease,
  logger: LeaseLogger,
  { thread, run: assigned = { id: randomUUID(), generation: 1 } }: StartJobRequest,
) {
  const inThread = (id: string) => (thread ? `${thread}/${id}` : id)
  const run: RunGeneration = { ...assigned, id: inThread(assigned.id) }
  let jobId: string | undefined
  return {
    model: lease,
    activate(id: string) {
      jobId = id
      lease.activate(inThread(id), run)
    },
    close: reportedClose(lease, errorCode =>
      logger.error(
        {
          event: 'sandbox.model_lease.close.failed',
          jobId,
          runId: run.id,
          generation: run.generation,
          errorCode,
        },
        'model lease cleanup failed',
      ),
    ),
  }
}

/** Network rules without their proxy start nothing (ADR-003). */
async function openEgress(
  proxy: RunEgressProxy,
  network: Parameters<RunEgressProxy['open']>[0],
): Promise<EgressLease> {
  try {
    return await proxy.open(network)
  } catch (e) {
    throw new FailClosedError('egress-unavailable', String(e))
  }
}

function bindSockets(
  model: ReturnType<typeof bindLease>,
  connectors: ConnectorLease,
  egress: EgressLease | undefined,
  logger: LeaseLogger,
) {
  let jobId: string | undefined
  const report = (role: string) => (errorCode: string) =>
    logger.error(
      { event: `sandbox.${role}_lease.close.failed`, jobId, errorCode },
      `${role} lease cleanup failed`,
    )
  const closeConnector = reportedClose(connectors, report('connector'))
  const closeEgress = egress && reportedClose(egress, report('egress'))
  const close = async (keep: boolean) =>
    void (await Promise.all([model.close(keep), closeConnector(keep), closeEgress?.(keep)]))
  return {
    model: model.model,
    connectors,
    egress,
    activate(id: string) {
      jobId = id
      model.activate(id)
      connectors.activate(id)
      egress?.activate(id)
    },
    release: () => close(true),
    close: () => close(false),
  }
}

async function makeWritable(dir: string): Promise<void> {
  await chmod(dir, 0o700).catch(() => undefined)
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    if (e.isDirectory()) await makeWritable(join(dir, e.name))
  }
}

/** Best-effort: an agent-made undeletable entry must never crash the coordinator. */
async function disposeWorkspace(dir: string): Promise<void> {
  try {
    await makeWritable(dir)
    await rm(dir, { recursive: true, force: true })
  } catch (e) {
    console.error(`docker-pi: workspace disposal failed for ${dir}`, e)
  }
}
