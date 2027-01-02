import { posix } from 'node:path'
import { egressSocketPath } from '../egress-proxy/socket.js'

/** Line-oriented stdio of the process inside a container (pi `--mode rpc`). */
export interface RpcStdio {
  /** Write one record (the implementation appends the LF). */
  write(line: string): void
  /** Stdout records, split on LF only; ends when the process exits. */
  readonly lines: AsyncIterable<string>
  close(): void
}

/** The facts of a created container the isolation self-test checks. */
export interface ContainerInspect {
  readonly unsafeSettings: readonly string[]
  readonly networkMode: string
  readonly readonlyRootfs: boolean
  readonly capDrop: readonly string[]
  readonly securityOpt: readonly string[]
  readonly user: string
  readonly memoryBytes: number
  readonly pidsLimit: number
  readonly nanoCpus: number
  /** `host:container` pairs of every bind mount. */
  readonly binds: readonly string[]
  /** `KEY=value` environment entries. */
  readonly env: readonly string[]
}

/** Low-level Docker operations; the only thing that talks to the daemon (host-only). */
export interface DockerRuntime {
  ping(): Promise<void>
  /** `docker create <args>`; returns the container id. */
  create(args: readonly string[]): Promise<string>
  inspect(id: string): Promise<ContainerInspect>
  startIdle(id: string): Promise<void>
  verifyIsolation(id: string, spec: ContainerSpec): Promise<void>
  /** Ends every process of the container but its first. */
  quiesce(id: string): Promise<void>
  /** Launch the job in the verified container and attach its stdio. */
  attach(
    id: string,
    command: readonly string[],
    startup?: ContainerSpec['startup'],
  ): Promise<RpcStdio>
  /** Force-remove; idempotent. */
  remove(id: string): Promise<void>
}

/** Host-only image operations. No repository or proxy sockets are needed for the probe. */
export interface DockerBuildRuntime extends Pick<DockerRuntime, 'ping'> {
  buildImage(tag: string, dockerfile: string): Promise<void>
  imageVersion(tag: string, command: string): Promise<string>
}

/** ADR-003 isolation profile — one object so a profile change stays localized. */
export const ISOLATION_PROFILE = {
  network: 'none',
  user: '10001:10001',
  capDrop: 'ALL',
  securityOpt: 'no-new-privileges',
  cpus: 1,
  memoryBytes: 1024 * 1024 * 1024,
  pidsLimit: 256,
  workspaceMount: '/workspace',
  pluginsMount: '/plugins',
  home: '/tmp',
  idleCommand: ['-e', 'setInterval(() => {}, 60000)'],
} as const

export interface SocketMount {
  readonly hostPath: string
  readonly containerPath: string
}

interface ContainerBase {
  readonly image: string
  /** Host dir with the repository clone; the ONLY writable path. */
  readonly workspaceDir: string
  /** Command run in the container (e.g. `pi --mode rpc …`). */
  readonly command: readonly string[]
  /** A launcher confirms the job over IPC. Direct executables are ready on spawn. */
  readonly startup?: 'spawn' | 'ipc'
}

export type AgentContainerSpec = ContainerBase & {
  readonly purpose?: 'agent'
  /** Host dir with the plugin skills, mounted read-only (ADR-023). */
  readonly pluginsDir?: string | undefined
  /** Scoped credential/model/egress proxy Unix sockets. */
  readonly sockets: readonly SocketMount[]
}

type PersonalWorkspaceSpec = ContainerBase & {
  readonly purpose: 'personal-workspace'
  /** The separate, existing provider home, used only as a denied probe target. */
  readonly trustedHome: string
  readonly pluginsDir?: never
  readonly sockets: readonly []
}

export type ContainerSpec = AgentContainerSpec | PersonalWorkspaceSpec

/** Isolation could not be established; no container is left running (ADR-003). */
export class FailClosedError extends Error {
  constructor(
    readonly reason:
      | 'docker-unavailable'
      | 'egress-unavailable'
      | 'create-failed'
      | 'self-test-failed'
      | 'attach-failed'
      | 'unsafe-spec',
    detail: string,
  ) {
    super(`fail-closed (${reason}): ${detail}`)
    this.name = 'FailClosedError'
  }
}

const DOCKER_SOCKET = /docker\.sock/
const SANDBOX_HOME = `HOME=${ISOLATION_PROFILE.home}`
// Moby v28.0.0, oci/defaults.go: the default Linux executable search path.
const DOCKER_PATH = 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

const pluginsOf = ({ pluginsDir }: ContainerSpec) => (pluginsDir === undefined ? [] : [pluginsDir])

function expectedBinds(spec: ContainerSpec): string[] {
  return [
    `${spec.workspaceDir}:${ISOLATION_PROFILE.workspaceMount}:rw`,
    ...pluginsOf(spec).map(dir => `${dir}:${ISOLATION_PROFILE.pluginsMount}:ro`),
    ...spec.sockets.map(s => `${s.hostPath}:${s.containerPath}:ro`),
  ]
}

function unsafePath(path: string): boolean {
  return (
    !posix.isAbsolute(path) ||
    path === '/' ||
    posix.normalize(path) !== path ||
    /[:,"]/.test(path) ||
    [...path].some(ch => ch.charCodeAt(0) < 32) ||
    DOCKER_SOCKET.test(path)
  )
}

function validateSpec(spec: ContainerSpec): void {
  if (spec.purpose === 'personal-workspace') {
    validatePersonalWorkspace(spec)
    return
  }
  const sources = [spec.workspaceDir, ...pluginsOf(spec), ...spec.sockets.map(s => s.hostPath)]
  const roles = spec.sockets.map(s => s.containerPath)
  const credential = roles.filter(path =>
    ['/run/cred.sock', '/run/credential-proxy.sock'].includes(path),
  )
  const model = roles.filter(path => ['/run/model.sock', '/run/model-proxy.sock'].includes(path))
  const egress = roles.filter(path => path === egressSocketPath)
  if (
    sources.some(unsafePath) ||
    new Set(sources).size !== sources.length ||
    egress.length > 1 ||
    roles.length !== 2 + egress.length ||
    credential.length !== 1 ||
    model.length !== 1 ||
    !spec.image ||
    spec.image.startsWith('-')
  ) {
    throw new FailClosedError(
      'unsafe-spec',
      'expected a job directory, image and distinct credential/model/egress proxy sockets',
    )
  }
}

function overlappingDirectories(first: string, second: string) {
  return first === second || first.startsWith(second + '/') || second.startsWith(first + '/')
}

function validatePersonalWorkspace(spec: PersonalWorkspaceSpec) {
  const { image, workspaceDir, trustedHome } = spec
  const invalidDirectory = [workspaceDir, trustedHome].some(
    path => unsafePath(path) || path.endsWith('/'),
  )
  if (
    invalidDirectory ||
    overlappingDirectories(workspaceDir, trustedHome) ||
    spec.sockets.length ||
    spec.pluginsDir ||
    !/^(?:[\w./:-]+@)?sha256:[a-f0-9]{64}$/.test(image) ||
    image.startsWith('-')
  )
    throw new FailClosedError('unsafe-spec', 'expected a pinned workspace with no provider mounts')
}

/** Shared by job containers and the installation version check. */
export function isolationArgs(): string[] {
  const p = ISOLATION_PROFILE
  return [
    '--no-healthcheck',
    '--network',
    p.network,
    '--user',
    p.user,
    '--read-only',
    '--cap-drop',
    p.capDrop,
    '--security-opt',
    p.securityOpt,
    '--cpus',
    String(p.cpus),
    '--memory',
    String(p.memoryBytes),
    '--pids-limit',
    String(p.pidsLimit),
    '--tmpfs',
    p.home,
    '--env',
    SANDBOX_HOME,
  ]
}

/** `docker create` argv for a spec under the ADR-003 profile. */
export function buildCreateArgs(spec: ContainerSpec): string[] {
  validateSpec(spec)
  const p = ISOLATION_PROFILE
  return [
    'create',
    ...(spec.purpose === 'personal-workspace' ? ['--pull=never'] : []),
    ...isolationArgs(),
    '-i',
    '--workdir',
    p.workspaceMount,
    '--mount',
    `type=bind,src=${spec.workspaceDir},dst=${p.workspaceMount},bind-recursive=disabled`,
    ...pluginsOf(spec).flatMap(dir => [
      '--mount',
      `type=bind,src=${dir},dst=${p.pluginsMount},readonly,bind-recursive=disabled`,
    ]),
    ...spec.sockets.flatMap(s => [
      '--mount',
      `type=bind,src=${s.hostPath},dst=${s.containerPath},readonly`,
    ]),
    '--entrypoint',
    'node',
    spec.image,
    ...p.idleCommand,
  ]
}

function approvedEnvironment(env: readonly string[]): boolean {
  return (
    env.includes(SANDBOX_HOME) &&
    (env.length === 1 || (env.length === 2 && env.includes(DOCKER_PATH)))
  )
}

function mountViolations(spec: ContainerSpec, binds: readonly string[]): string[] {
  const expected = expectedBinds(spec)
  if (binds.length === expected.length && expected.every(b => binds.includes(b))) return []
  return [`mounts expected=${JSON.stringify(expected)} actual=${JSON.stringify(binds)}`]
}

/** Violations of the ADR-003 profile in a created container (empty = passes). */
export function profileViolations(spec: ContainerSpec, c: ContainerInspect): string[] {
  const p = ISOLATION_PROFILE
  const checks: Array<[boolean, string]> = [
    [c.networkMode !== p.network, `network=${c.networkMode}`],
    [!c.readonlyRootfs, 'rootfs-writable'],
    [c.user !== p.user, `user=${c.user || 'root'}`],
    [!c.capDrop.includes(p.capDrop), 'caps-not-dropped'],
    [!c.securityOpt.includes(p.securityOpt), 'no-new-privileges-missing'],
    [c.memoryBytes !== p.memoryBytes, `memory expected=${p.memoryBytes} actual=${c.memoryBytes}`],
    [c.pidsLimit !== p.pidsLimit, `pids expected=${p.pidsLimit} actual=${c.pidsLimit}`],
    [c.nanoCpus !== p.cpus * 1e9, `nanoCpus expected=${p.cpus * 1e9} actual=${c.nanoCpus}`],
    [!approvedEnvironment(c.env), 'unapproved environment'],
  ]
  return [
    ...c.unsafeSettings,
    ...checks.filter(([bad]) => bad).map(([, why]) => why),
    ...mountViolations(spec, c.binds),
  ]
}

export interface StartedContainer {
  readonly id: string
  readonly stdio: RpcStdio
}

/**
 * One container per job under the ADR-003 profile. Fails closed: Docker
 * unavailable, create/pull failure, or a created container that fails the
 * profile self-test leaves nothing running and no handle (AC-6).
 */
export class DockerLifecycle {
  private readonly containers = new Set<string>()

  constructor(private readonly runtime: DockerRuntime) {}

  async start(spec: ContainerSpec, beforeAttach?: (id: string) => void): Promise<StartedContainer> {
    const args = buildCreateArgs(spec)
    try {
      await this.runtime.ping()
    } catch (e) {
      throw new FailClosedError('docker-unavailable', String(e))
    }
    let id: string
    try {
      id = await this.runtime.create(args)
      this.containers.add(id)
    } catch (e) {
      throw new FailClosedError('create-failed', String(e))
    }
    return this.launch(id, spec, beforeAttach, async () => {
      await this.checkProfile(id, spec)
      await this.runtime.startIdle(id)
    })
  }

  /** The next job of a kept container, under the checks of the first; a failure removes it. */
  restart(
    id: string,
    spec: ContainerSpec,
    beforeAttach?: (id: string) => void,
  ): Promise<StartedContainer> {
    if (spec.purpose === 'personal-workspace')
      return Promise.reject(
        new FailClosedError('unsafe-spec', 'personal jobs require a fresh workspace'),
      )
    return this.launch(id, spec, beforeAttach)
  }

  /** Ends the job's processes; the container and its files stay. */
  quiesce(id: string): Promise<void> {
    return this.runtime.quiesce(id)
  }

  private async launch(
    id: string,
    spec: ContainerSpec,
    beforeAttach?: (id: string) => void,
    prepare?: () => Promise<void>,
  ): Promise<StartedContainer> {
    try {
      await prepare?.()
      await this.checkProfile(id, spec)
      await this.runtime.verifyIsolation(id, spec)
    } catch (e) {
      await this.stop(id)
      throw new FailClosedError('self-test-failed', e instanceof Error ? e.message : String(e))
    }
    try {
      beforeAttach?.(id)
      const stdio = spec.startup
        ? await this.runtime.attach(id, spec.command, spec.startup)
        : await this.runtime.attach(id, spec.command)
      return { id, stdio }
    } catch (e) {
      await this.stop(id)
      if (e instanceof FailClosedError) throw e
      throw new FailClosedError('attach-failed', String(e))
    }
  }

  private async checkProfile(id: string, spec: ContainerSpec): Promise<void> {
    const violations = profileViolations(spec, await this.runtime.inspect(id))
    if (violations.length) {
      if (spec.purpose === 'personal-workspace')
        throw new Error('personal workspace isolation profile mismatch')
      throw new Error(violations.join(', '))
    }
  }

  /** A daemon outage leaves the container counted until removal is confirmed. */
  async stop(id: string): Promise<void> {
    let delay = 1000
    while (this.containers.has(id)) {
      try {
        await this.runtime.remove(id)
        this.containers.delete(id)
      } catch {
        await new Promise(resolve => setTimeout(resolve, delay).unref())
        delay = Math.min(delay * 2, 30000)
      }
    }
  }
}
