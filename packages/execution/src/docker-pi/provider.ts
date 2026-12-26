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
} from './docker-lifecycle.js'
import { checkPluginSkills, type ReportLeftOut } from '../repository-workspace/plugin-skills.js'
import { SKILL_MANIFEST } from '../repository-workspace/skill-loader.js'
import { settleWorkspace } from '../repository-workspace/settle-workspace.js'
import { ClaudeCodeAdapter } from './claude-code.js'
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
  /** The only way out of a job whose environment has network rules. */
  readonly egressProxy: RunEgressProxy
  /** How long `stop` waits for pi to settle the abort before forcing teardown. */
  readonly stopTimeoutMs?: number
  /** Saves the job output; the workspace is removed only after a verified save (`settleWorkspace`). */
  readonly settle?: (jobId: string, output: string) => Promise<{ readonly verified: boolean }>
}

interface JobState {
  readonly uncertain: ConnectorLease['uncertain']
  readonly closeLease: () => Promise<void>
  readonly containerId: string
  readonly dispose: () => Promise<void>
  readonly adapter: PiRpcAdapter | ClaudeCodeAdapter
  readonly disposePlugins: () => Promise<void>
  readonly events: AsyncQueue<SandboxEvent>
  readonly outputs: string[]
  result?: Promise<SandboxResult>
  stopping: boolean
  done: Promise<void>
}

async function launchFor(
  { agents, image }: DockerPiProviderDeps,
  { snapshot, requester }: StartJobRequest,
) {
  if (!snapshot || snapshot.agent === 'pi') return { image, Adapter: PiRpcAdapter, requester }
  if (snapshot.agent !== 'claude-code' || !agents || !(await isClaudeCodeActive(agents)))
    throw new Error('Docker agent unavailable')
  return {
    image: dockerAgents[snapshot.agent].image,
    Adapter: ClaudeCodeAdapter,
    requester: undefined,
  }
}

/** One container per job, with the same isolation and accounting for both agents (ADR-024). */
export class DockerPiSandboxProvider implements SandboxProvider {
  private readonly jobs = new Map<string, JobState>()
  private readonly logger: LeaseLogger

  constructor(private readonly deps: DockerPiProviderDeps) {
    this.logger = deps.logger ?? createLogger()
  }

  async startJob(request: StartJobRequest): Promise<SandboxJob> {
    const agent = await launchFor(this.deps, request)
    const pi = request.snapshot?.agent !== 'claude-code'
    const mount = await this.deps.resolveMount(request.repo, pi ? request : undefined)
    const plugins = await this.mountPlugins(request, pi ? mount.plugins : undefined)
    const workspaceDir = await this.prepare(request, mount, plugins.dispose)
    const dispose = () => disposeWorkspace(workspaceDir)
    const own = mount.skills.map(skill => `${ISOLATION_PROFILE.workspaceMount}/${skill}`)
    const spec = { workspaceDir, pluginsDir: plugins.dir, skills: [...own, ...plugins.skills] }
    const { container, ...leases } = await this.launch(request, agent, spec).catch(async e => {
      await Promise.all([dispose(), plugins.dispose()])
      throw e
    })
    const jobId = container.id
    const state: JobState = {
      ...leases,
      containerId: container.id,
      dispose,
      disposePlugins: plugins.dispose,
      adapter: new agent.Adapter(container.stdio),
      events: new AsyncQueue<SandboxEvent>(),
      outputs: [],
      stopping: false,
      done: Promise.resolve(),
    }
    try {
      state.events.push({ type: 'started', jobId })
      state.adapter.prompt(request.prompt)
      state.events.push({ type: 'input-received', jobId, text: request.prompt })
    } catch (e) {
      await this.reap(state)
      throw e
    }
    this.jobs.set(jobId, state)
    state.done = this.pump(jobId, state)
    return { jobId }
  }

  /** The container with its leases; a failed start leaves none open. */
  private async launch(
    request: StartJobRequest,
    { image, requester }: Awaited<ReturnType<typeof launchFor>>,
    { skills, ...dirs }: Pick<ContainerSpec, 'workspaceDir' | 'pluginsDir'> & { skills: string[] },
  ) {
    const leases = await openLeases(this.deps, this.logger, request, requester)
    try {
      const container = await this.deps.lifecycle.start(
        {
          image,
          ...dirs,
          sockets: leases.sockets,
          command: modelCommand(leases.model, skills, request.snapshot, leases),
          startup: 'ipc',
        },
        leases.bound.activate,
      )
      return { container, uncertain: leases.connectors.uncertain, closeLease: leases.bound.close }
    } catch (e) {
      await leases.bound.close()
      throw e
    }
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

  /** The channel's plugin skills on this host, and where the container finds them. */
  private async mountPlugins(request: StartJobRequest, plugins: SessionMount['plugins'] = []) {
    const copy = plugins.length ? await this.deps.copyPlugins?.(plugins) : undefined
    const { dir, ready = [], leftOut = plugins } = copy ?? {}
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
    return { dir: ready.length ? dir : undefined, skills, dispose }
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
    if (state.result || state.stopping) throw new Error(`job ${jobId} is not running`)
    state.stopping = true
    void state.closeLease()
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
    state.result ??= this.reap(state, () => this.release(jobId, state)).then(() => {
      if (status === 'stopped' || status === 'completed') state.events.push({ type: status, jobId })
      state.events.end()
      return { jobId, status, output: state.outputs.join('') }
    })
    return state.result
  }

  /** Without a saver the workspace goes; with one it stays unless the save is verified. */
  private async release(jobId: string, state: JobState): Promise<void> {
    const { settle } = this.deps
    if (!settle) return state.dispose()
    const save = await settle(jobId, state.outputs.join('')).catch(() => ({ verified: false }))
    await settleWorkspace(save, state.dispose)
  }

  private async reap(state: JobState, release = state.dispose): Promise<void> {
    try {
      state.adapter.close()
    } catch {
      // A broken stdio pipe must not prevent container removal.
    }
    try {
      await this.deps.lifecycle.stop(state.containerId)
    } finally {
      await Promise.all([state.closeLease(), release(), state.disposePlugins()])
    }
  }

  private require(jobId: string): JobState {
    const state = this.jobs.get(jobId)
    if (state === undefined) throw new UnknownJobError(jobId)
    return state
  }
}

/** A close that never rejects, runs once and reports only a known errno code. */
function reportedClose(
  lease: { close(): Promise<void> },
  report: (errorCode: string) => void,
): () => Promise<void> {
  let closing: Promise<void> | undefined
  async function close() {
    try {
      await lease.close()
    } catch (error) {
      // Messages, paths and custom error fields may contain credentials.
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      report(typeof code === 'string' && Object.hasOwn(constants.errno, code) ? code : 'UNKNOWN')
    }
  }
  return () => (closing ??= close())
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

/** The leases of a job activate and close together. */
function withLease(
  others: ReturnType<typeof bindLease>,
  lease: Pick<EgressLease, 'activate' | 'close'>,
  role: 'connector' | 'egress',
  logger: LeaseLogger,
): ReturnType<typeof bindLease> {
  let jobId: string | undefined
  const close = reportedClose(lease, errorCode =>
    logger.error(
      { event: `sandbox.${role}_lease.close.failed`, jobId, errorCode },
      `${role} lease cleanup failed`,
    ),
  )
  return {
    activate(id: string) {
      jobId = id
      others.activate(id)
      lease.activate(id)
    },
    close: async () => void (await Promise.all([others.close(), close()])),
  }
}

/** The sockets of a job; a failure closes those already open. */
async function openLeases(
  { modelProxy, connectorProxy, egressProxy }: DockerPiProviderDeps,
  logger: LeaseLogger,
  request: StartJobRequest,
  requester: StartJobRequest['requester'],
) {
  const network = request.snapshot?.agent === 'pi' ? request.snapshot.network : undefined
  const model = await modelProxy.open(request.snapshot)
  let bound = bindLease(model, logger, request)
  try {
    const connectors = await connectorProxy.open(requester)
    bound = withLease(bound, connectors, 'connector', logger)
    const egress = network && (await openEgress(egressProxy, network))
    if (egress) bound = withLease(bound, egress, 'egress', logger)
    const sockets = [connectors.socket, model.socket, ...(egress ? [egress.socket] : [])]
    return { model, connectors, egress, sockets, bound }
  } catch (e) {
    await bound.close()
    throw e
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
