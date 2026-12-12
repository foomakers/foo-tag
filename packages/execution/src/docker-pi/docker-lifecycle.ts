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
  /** Start the container attached to its stdio. */
  attach(id: string): Promise<RpcStdio>
  /** Force-remove; idempotent. */
  remove(id: string): Promise<void>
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
  home: '/tmp',
} as const

export interface SocketMount {
  readonly hostPath: string
  readonly containerPath: string
}

export interface ContainerSpec {
  readonly image: string
  /** Host dir with the repository clone; the ONLY writable path. */
  readonly workspaceDir: string
  /** Proxy Unix sockets (credential/model proxy) — the only other mounts. */
  readonly sockets: readonly SocketMount[]
  /** Command run in the container (e.g. `pi --mode rpc …`). */
  readonly command: readonly string[]
}

/** Isolation could not be established; no container is left running (ADR-003). */
export class FailClosedError extends Error {
  constructor(
    readonly reason:
      | 'docker-unavailable'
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

/** `docker create` argv for a spec under the ADR-003 profile. */
export function buildCreateArgs(spec: ContainerSpec): string[] {
  const p = ISOLATION_PROFILE
  return [
    'create',
    '-i',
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
    `HOME=${p.home}`,
    '--workdir',
    p.workspaceMount,
    '--volume',
    `${spec.workspaceDir}:${p.workspaceMount}:rw`,
    ...spec.sockets.flatMap(s => ['--volume', `${s.hostPath}:${s.containerPath}`]),
    spec.image,
    ...spec.command,
  ]
}

const SECRET_ENV = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i

const isRoot = (user: string): boolean => user === '' || user === 'root' || /^0(:|$)/.test(user)

function mountViolations(spec: ContainerSpec, binds: readonly string[]): string[] {
  const allowed = new Set([
    `${spec.workspaceDir}:${ISOLATION_PROFILE.workspaceMount}:rw`,
    ...spec.sockets.map(s => `${s.hostPath}:${s.containerPath}`),
  ])
  return binds
    .filter(b => !allowed.has(b) || DOCKER_SOCKET.test(b))
    .map(b => `unexpected-mount=${b}`)
}

/** Violations of the ADR-003 profile in a created container (empty = passes). */
export function profileViolations(spec: ContainerSpec, c: ContainerInspect): string[] {
  const p = ISOLATION_PROFILE
  const checks: Array<[boolean, string]> = [
    [c.networkMode !== p.network, `network=${c.networkMode}`],
    [!c.readonlyRootfs, 'rootfs-writable'],
    [isRoot(c.user), `user=${c.user || 'root'}`],
    [!c.capDrop.includes(p.capDrop), 'caps-not-dropped'],
    [!c.securityOpt.includes(p.securityOpt), 'no-new-privileges-missing'],
    [c.memoryBytes <= 0, 'no-memory-limit'],
    [c.pidsLimit <= 0, 'no-pids-limit'],
    [c.nanoCpus <= 0, 'no-cpu-limit'],
    [c.env.some(e => SECRET_ENV.test(e.split('=')[0] ?? '')), 'secret-in-env'],
  ]
  return [...checks.filter(([bad]) => bad).map(([, why]) => why), ...mountViolations(spec, c.binds)]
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

  async start(spec: ContainerSpec): Promise<StartedContainer> {
    const mounts = [spec.workspaceDir, ...spec.sockets.map(s => s.hostPath)]
    if (mounts.some(m => DOCKER_SOCKET.test(m))) {
      throw new FailClosedError('unsafe-spec', 'docker socket must never be mounted')
    }
    try {
      await this.runtime.ping()
    } catch (e) {
      throw new FailClosedError('docker-unavailable', String(e))
    }
    let id: string
    try {
      id = await this.runtime.create(buildCreateArgs(spec))
      this.containers.add(id)
    } catch (e) {
      throw new FailClosedError('create-failed', String(e))
    }
    try {
      const violations = profileViolations(spec, await this.runtime.inspect(id))
      if (violations.length > 0)
        throw new FailClosedError('self-test-failed', violations.join(', '))
      return { id, stdio: await this.runtime.attach(id) }
    } catch (e) {
      await this.stop(id)
      if (e instanceof FailClosedError) throw e
      throw new FailClosedError('attach-failed', String(e))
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
