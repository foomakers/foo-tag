import { randomUUID } from 'node:crypto'
import { chmod, readdir, rm } from 'node:fs/promises'
import { constants } from 'node:os'
import { join } from 'node:path'
import { createLogger, type Logger } from '@learnn/shared'
import { AsyncQueue } from '../managed-agents/async-queue.js'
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
import { UnknownJobError } from '../sandbox-provider.js'
import type { ContainerSpec, DockerLifecycle, RpcStdio, SocketMount } from './docker-lifecycle.js'
import { settleWorkspace } from '../repository-workspace/settle-workspace.js'
import { PiRpcAdapter } from './pi-rpc-adapter.js'

/** Checks the repository out at the service-recorded commit; returns a per-job host dir the provider removes when the job ends. */
export type PrepareWorkspace = (repo: string, commit: string) => Promise<string>

type LeaseLogger = Pick<Logger, 'error'>

export interface DockerPiProviderDeps {
  readonly lifecycle: DockerLifecycle
  /** Commit and skills are pinned by our service, never by the container. */
  readonly resolveMount: MountResolver
  readonly prepareWorkspace: PrepareWorkspace
  readonly image: string
  readonly modelProxy: RunModelProxy
  readonly logger?: LeaseLogger
  /** Additional credential proxy socket mounts. */
  readonly sockets: readonly SocketMount[]
  /** How long `stop` waits for pi to settle the abort before forcing teardown. */
  readonly stopTimeoutMs?: number
  /** Saves the job output; the workspace is removed only once every output is verified as saved. */
  readonly settle?: (jobId: string, output: string) => Promise<{ readonly verified: boolean }>
  /** Containers at once, running or kept: a start at the cap stops the one kept for longest. */
  readonly maxSandboxes?: number
  /** A kept sandbox was stopped: its time elapsed, the cap needed its place, or `stop`. */
  readonly onStopped?: (key: string, sandboxId: string) => void
}

const MAX_SANDBOXES = 4

type Lease = ReturnType<typeof bindLease>

/** A container with its working tree. One job at a time runs in it. */
interface Box {
  readonly id: string
  readonly keep: KeepSandbox | undefined
  readonly spec: Omit<ContainerSpec, 'command'>
  readonly skills: readonly string[]
  readonly snapshot: StartJobRequest['snapshot']
  readonly dispose: () => Promise<void>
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
  readonly adapter: PiRpcAdapter
  readonly events: AsyncQueue<SandboxEvent>
  readonly outputs: string[]
  result?: Promise<SandboxResult>
  stopping: boolean
  done: Promise<void>
}

/**
 * The `docker-pi` sandbox provider (ADR-003/004): one container per job under
 * the isolation profile, running `pi --mode rpc` over a clone at the recorded
 * commit. Status and output derive from pi's RPC stream only; job state, budget
 * and triage stay in our service.
 */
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

  async startJob(request: StartJobRequest): Promise<SandboxJob> {
    const { keep } = request
    const continued = keep && (await this.continueKept(keep, request))
    if (continued) return { ...continued, restored: { state: 'same-sandbox' } }
    await this.makeRoom()
    const mount = await this.deps.resolveMount(request.repo).catch(this.leaveRoom)
    const { box, stdio } = await this.createBox(request, mount).catch(this.leaveRoom)
    const { commit } = mount
    const job = await this.run(box, box.id, stdio, request.prompt).catch(async (e: unknown) => {
      await this.remove(box)
      throw e
    })
    return keep ? { ...job, restored: { state: 'new-sandbox', commit } } : job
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
    if (box.id !== resume?.sandboxId) {
      await this.stopWaiting(key)
      return undefined
    }
    // A model that cannot be served is not the sandbox's fault: it keeps waiting.
    const { socket } = box.lease
    const modelLease = await this.deps.modelProxy.open(request.snapshot, socket).catch(error => {
      if (this.waiting.get(key)?.box === box) throw error
    })
    if (!modelLease || this.waiting.get(key)?.box !== box) return undefined
    this.take(key)
    box.lease = bindLease(modelLease, this.logger, request)
    const jobId = `${box.id}-${randomUUID().slice(0, 8)}`
    try {
      return await this.run(box, jobId, await this.restart(box, jobId, modelLease), request.prompt)
    } catch {
      this.logger.error({ event: 'sandbox.restart.failed', jobId }, 'kept sandbox replaced')
      await this.remove(box)
      return undefined
    }
  }

  /** A new pi, with a new capability, on the container's own socket and environment. */
  private async restart(box: Box, jobId: string, modelLease: ModelLease): Promise<RpcStdio> {
    const variables = box.snapshot?.variables ?? []
    // The setup script has already run: its effects are still in the container.
    const command = modelCommand(modelLease, box.skills, { variables })
    const activate = () => box.lease.activate(jobId)
    const { lifecycle } = this.deps
    return (await lifecycle.restart(box.id, { ...box.spec, command }, activate)).stdio
  }

  private async createBox(request: StartJobRequest, { commit, skills }: SessionMount) {
    const { keep, snapshot, repo } = request
    const workspaceDir = await this.deps.prepareWorkspace(repo, commit)
    const dispose = () => disposeWorkspace(workspaceDir)
    let lease: Lease | undefined
    try {
      const modelLease = await this.deps.modelProxy.open(snapshot)
      lease = bindLease(modelLease, this.logger, request)
      const sockets = [...this.deps.sockets, modelLease.socket]
      const spec = { image: this.deps.image, workspaceDir, sockets }
      const command = modelCommand(modelLease, skills, snapshot)
      const { id, stdio } = await this.deps.lifecycle.start({ ...spec, command }, lease.activate)
      const box: Box = { id, keep, spec, skills, snapshot, dispose, lease, unsaved: false }
      return { box, stdio }
    } catch (e) {
      await lease?.close()
      await dispose()
      throw e
    }
  }

  private async run(box: Box, jobId: string, stdio: RpcStdio, prompt: string): Promise<SandboxJob> {
    const state: JobState = {
      box,
      adapter: new PiRpcAdapter(stdio),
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
    return state.result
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
    return this.deps.lifecycle.quiesce(box.id).then(
      () => true,
      () => false,
    )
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

  private async stopWaiting(key: string): Promise<void> {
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
        settleWorkspace({ verified: !box.unsaved }, box.dispose),
      ])
    }
  }

  private require(jobId: string): JobState {
    const state = this.jobs.get(jobId)
    if (state === undefined) throw new UnknownJobError(jobId)
    return state
  }
}

/** Without an answer from pi its setup may have failed: the next run needs a new sandbox. */
const canContinue = ({ box, adapter }: JobState, status: SandboxJobStatus): boolean =>
  !!box.keep?.minutes && status !== 'stopped' && adapter.started

/** A broken stdio pipe must not prevent container removal. */
function closeQuietly(adapter: PiRpcAdapter): void {
  try {
    adapter.close()
  } catch {
    // The container goes, or its processes are ended, anyway.
  }
}

function bindLease(
  lease: ModelLease,
  logger: LeaseLogger,
  { thread, run: assigned = { id: randomUUID(), generation: 1 } }: StartJobRequest,
) {
  const inThread = (id: string) => (thread ? `${thread}/${id}` : id)
  const run: RunGeneration = { ...assigned, id: inThread(assigned.id) }
  let jobId: string | undefined
  let closing: Promise<void> | undefined
  async function end(keepSocket?: boolean) {
    try {
      await lease.close(keepSocket)
    } catch (error) {
      // Messages, paths and custom error fields may contain credentials.
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      const errorCode =
        typeof code === 'string' && Object.hasOwn(constants.errno, code) ? code : 'UNKNOWN'
      logger.error(
        {
          event: 'sandbox.model_lease.close.failed',
          jobId,
          runId: run.id,
          generation: run.generation,
          errorCode,
        },
        'model lease cleanup failed',
      )
    }
  }
  return {
    socket: lease.socket,
    activate(id: string) {
      jobId = id
      lease.activate(inThread(id), run)
    },
    /** Ends the capability; the socket stays for the container's next job. */
    release: () => end(true),
    close: () => (closing ??= end()),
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
