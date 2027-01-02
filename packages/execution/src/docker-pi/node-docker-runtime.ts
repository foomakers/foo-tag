import { execFile, spawn } from 'node:child_process'
import { mkdtemp, realpath, rmdir, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { egressSocketPath } from '../egress-proxy/socket.js'
import { runIsolationSelfTest, type ProbeTargets } from './isolation-self-test.js'
import { ISOLATION_PROFILE, isolationArgs } from './docker-lifecycle.js'
import type {
  ContainerInspect,
  ContainerSpec,
  DockerBuildRuntime,
  DockerRuntime,
  RpcStdio,
} from './docker-lifecycle.js'

/** Runs `docker <args>`; resolves stdout, rejects on non-zero exit. */
export type DockerExec = (args: readonly string[], input?: string) => Promise<string>

const nodeDockerExec: DockerExec = (args, input) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      'docker',
      [...args],
      { timeout: args[0] === 'build' ? 540_000 : 10_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) =>
        error ? reject(new Error(String(stderr).trim() || error.message)) : resolve(String(stdout)),
    )
    if (input !== undefined) child.stdin?.on('error', reject).end(input)
  })

function attachDocker(args: readonly string[]) {
  return spawn('docker', args, { stdio: ['pipe', 'pipe', 'ignore'] })
}
export type DockerAttach = typeof attachDocker

/** Split a byte stream into records on LF only (CR stripped), per the pi RPC framing. */
export async function* splitLines(chunks: AsyncIterable<Buffer | string>): AsyncGenerator<string> {
  let rest = ''
  for await (const chunk of chunks) {
    rest += String(chunk)
    let i = rest.indexOf('\n')
    while (i >= 0) {
      yield rest.slice(0, i).replace(/\r$/, '')
      rest = rest.slice(i + 1)
      i = rest.indexOf('\n')
    }
  }
  if (rest !== '') yield rest.replace(/\r$/, '')
}

interface RawInspect {
  Mounts?: { Type: string; Source: string; Destination: string; RW: boolean }[]
  Config?: {
    User?: string
    Env?: string[]
    Entrypoint?: string[]
    Cmd?: string[]
    Healthcheck?: { Test?: unknown } | null
  }
  HostConfig?: {
    Mounts?: {
      Type: string
      Source: string
      Target: string
      BindOptions?: { NonRecursive?: boolean }
    }[]
    Privileged?: boolean
    CapAdd?: string[] | null
    Devices?: unknown[] | null
    DeviceRequests?: unknown[] | null
    PidMode?: string
    IpcMode?: string
    Tmpfs?: Record<string, string>
    NetworkMode?: string
    ReadonlyRootfs?: boolean
    CapDrop?: string[] | null
    SecurityOpt?: string[] | null
    Memory?: number
    PidsLimit?: number | null
    NanoCpus?: number
  }
}

const or = <T>(value: T | null | undefined, fallback: T): T => value ?? fallback

function unverifiedWorkspaceBind(raw: RawInspect): boolean {
  const target = ISOLATION_PROFILE.workspaceMount
  const workspace = raw.Mounts?.find(m => m.Destination === target)
  // The profile separately requires the workspace in the effective bind list.
  if (!workspace) return false
  // Docker CLI v28.0.0 maps bind-recursive=disabled to BindOptions.NonRecursive.
  // Top-level Mounts reports the effective bind paths and mode, but omits this option.
  const configured = or(raw.HostConfig?.Mounts, []).filter(m => m.Target === target)
  const [bind] = configured
  return (
    configured.length !== 1 ||
    bind?.Type !== 'bind' ||
    bind.Source !== workspace.Source ||
    bind.BindOptions?.NonRecursive !== true
  )
}

function unsafeSettings(raw: RawInspect): string[] {
  const h = or(raw.HostConfig, {})
  const config = or(raw.Config, {})
  const checks: Array<[boolean, string]> = [
    [unverifiedWorkspaceBind(raw), 'unverified workspace bind'],
    [h.Privileged !== false, 'privileged setting'],
    [Boolean(or(h.CapAdd, []).length), 'added capabilities'],
    [or(h.Devices, []).length + or(h.DeviceRequests, []).length > 0, 'devices'],
    [Boolean(h.PidMode), 'shared PID namespace'],
    [!['', 'private', 'shareable', 'none'].includes(or(h.IpcMode, '')), 'shared IPC namespace'],
    [JSON.stringify(Object.keys(h.Tmpfs ?? {})) !== '["/tmp"]', 'unexpected tmpfs'],
    [JSON.stringify(config.Entrypoint) !== '["node"]', 'unverified entrypoint'],
    [
      config.Healthcheck != null && JSON.stringify(config.Healthcheck.Test) !== '["NONE"]',
      'unverified healthcheck',
    ],
    [
      JSON.stringify(config.Cmd) !== JSON.stringify(ISOLATION_PROFILE.idleCommand),
      'unverified command',
    ],
    [!Array.isArray(config.Env), 'missing environment'],
  ]
  return checks.filter(([invalid]) => invalid).map(([, reason]) => reason)
}

/** Map `docker inspect` JSON onto the facts the self-test checks. */
export function parseInspect(json: string): ContainerInspect {
  const raw = or((JSON.parse(json) as RawInspect[])[0], {})
  const h = or(raw.HostConfig, {})
  return {
    unsafeSettings: unsafeSettings(raw),
    networkMode: or(h.NetworkMode, ''),
    readonlyRootfs: h.ReadonlyRootfs === true,
    capDrop: or(h.CapDrop, []),
    securityOpt: or(h.SecurityOpt, []),
    user: or(raw.Config?.User, ''),
    memoryBytes: or(h.Memory, 0),
    pidsLimit: or(h.PidsLimit, 0),
    nanoCpus: or(h.NanoCpus, 0),
    binds: or(raw.Mounts, [])
      .filter(m => !(m.Type === 'tmpfs' && m.Destination === '/tmp'))
      .map(m =>
        m.Type === 'bind' && typeof m.RW === 'boolean'
          ? `${m.Source}:${m.Destination}:${m.RW ? 'rw' : 'ro'}`
          : `unexpected ${m.Type} at ${m.Destination}`,
      ),
    env: or(raw.Config?.Env, []),
  }
}

async function hostCheck<T>(name: string, operation: Promise<T>): Promise<T> {
  try {
    return await operation
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`${name} host check failed: ${detail}`, { cause })
  }
}

function socketRole(containerPath: string): string {
  if (containerPath === egressSocketPath) return 'egress socket'
  return containerPath.startsWith('/run/model') ? 'model socket' : 'credential socket'
}

const egressPath = ({ sockets }: ContainerSpec) =>
  sockets.find(s => s.containerPath === egressSocketPath)?.containerPath

// On Linux -1 is every process the caller may signal, except itself and the container's first.
// ESRCH: there was none.
const endAllProcesses = `
  try {
    process.kill(-1, 'SIGKILL')
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
`

/** Default `DockerRuntime` over the host `docker` CLI. */
export class NodeDockerRuntime implements DockerRuntime, DockerBuildRuntime {
  constructor(
    private readonly exec: DockerExec = nodeDockerExec,
    private readonly dbPath = process.env['DB_PATH'],
    private readonly spawnDocker: DockerAttach = attachDocker,
  ) {}

  async ping(): Promise<void> {
    const version = await this.exec(['version', '--format', '{{.Server.Version}}'])
    if (!version.trim()) throw new Error('Docker daemon returned no server version')
  }

  async buildImage(tag: string, dockerfile: string): Promise<void> {
    await this.exec(['build', '-t', tag, '-'], dockerfile)
  }

  imageVersion(tag: string, command: string): Promise<string> {
    return this.exec(['run', '--rm', '--pull=never', ...isolationArgs(), tag, command, '--version'])
  }

  async create(args: readonly string[]): Promise<string> {
    return (await this.exec(args)).trim()
  }

  async inspect(id: string): Promise<ContainerInspect> {
    return parseInspect(await this.exec(['inspect', id]))
  }

  async startIdle(id: string): Promise<void> {
    await this.exec(['start', id])
  }

  async quiesce(id: string): Promise<void> {
    await this.exec(['exec', '--workdir', '/', id, 'node', '-e', endAllProcesses])
  }

  async verifyIsolation(id: string, spec: ContainerSpec): Promise<void> {
    if (!this.dbPath || this.dbPath === ':memory:')
      throw new Error('database probe requires a host database file')
    const database = await hostCheck('database', realpath(resolve(this.dbPath)))
    if (!(await hostCheck('database', stat(database))).isFile())
      throw new Error('database probe target must be a file')
    const workspace = await hostCheck('workspace', realpath(spec.workspaceDir))
    const personalTargets = await this.verifyPersonalWorkspacePaths(spec, workspace)
    const databaseRelative = relative(workspace, database)
    if (!(databaseRelative === '..' || databaseRelative.startsWith('..' + sep))) {
      throw new Error('database is inside the mounted workspace')
    }
    const identities = new Set<string>()
    for (const mount of spec.sockets) {
      const role = socketRole(mount.containerPath)
      const source = await hostCheck(role, realpath(mount.hostPath))
      const socket = await hostCheck(role, stat(source, { bigint: true }))
      if (source.includes('docker.sock') || !socket.isSocket()) {
        throw new Error(`invalid proxy socket at ${mount.hostPath}`)
      }
      identities.add(`${socket.dev}:${socket.ino}`)
    }
    if (identities.size !== spec.sockets.length) {
      throw new Error('proxies must use distinct sockets')
    }
    const sibling = await hostCheck('workspace', mkdtemp(join(dirname(workspace), '.isolation-')))
    await this.probeAndCleanUp(id, {
      database,
      workspace: sibling,
      egress: egressPath(spec),
      ...personalTargets,
    })
  }

  private async verifyPersonalWorkspacePaths(
    spec: ContainerSpec,
    workspace: string,
  ): Promise<Pick<ProbeTargets, 'trustedHome' | 'personalWorkspace'> | undefined> {
    if (spec.purpose !== 'personal-workspace') return undefined
    const trustedHome = await realpath(spec.trustedHome)
    if (
      workspace !== spec.workspaceDir ||
      trustedHome !== spec.trustedHome ||
      !(await stat(trustedHome)).isDirectory()
    )
      throw new Error('personal workspace and provider home must be separate canonical directories')
    return { trustedHome, personalWorkspace: ISOLATION_PROFILE.workspaceMount }
  }

  private async probeAndCleanUp(id: string, targets: ProbeTargets): Promise<void> {
    let probeError: Error | undefined
    try {
      await runIsolationSelfTest(this.exec, id, targets)
    } catch (cause) {
      probeError = cause instanceof Error ? cause : new Error(String(cause))
    }
    try {
      await hostCheck('workspace', rmdir(targets.workspace))
    } catch (cleanup) {
      if (!probeError) throw cleanup
      const detail = cleanup instanceof Error ? cleanup.message : String(cleanup)
      throw new AggregateError([probeError, cleanup], `${probeError.message}; ${detail}`)
    }
    if (probeError) throw probeError
  }

  async attach(
    id: string,
    command: readonly string[],
    startup: ContainerSpec['startup'] = 'spawn',
  ): Promise<RpcStdio> {
    // Hold RPC output until the launcher confirms that setup succeeded and pi spawned.
    const launch = `
      const [startup, file, ...args] = process.argv.slice(1)
      const stdio = ['inherit', 'pipe', 'inherit']
      if (startup === 'ipc') stdio.push('ipc')
      const child = require('node:child_process').spawn(file, args, { stdio })
      const started = () => { console.log('job-started'); child.stdout.pipe(process.stdout) }
      if (startup === 'ipc') child.once('message', msg => { if (msg === 'job-started') started() })
      else child.once('spawn', started)
      child.once('close', code => { process.exitCode = code ?? 1 })
    `
    const args = ['exec', '-i', id, 'node', '-e', launch, '--', startup, ...command]
    const child = this.spawnDocker(args)
    const lines = splitLines(child.stdout)
    const started = new Promise<void>((success, fail) => {
      child.once('error', fail)
      lines.next().then(first => {
        if (first.value === 'job-started' && !first.done) success()
        else fail(new Error('job executable did not start'))
      }, fail)
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), startup === 'ipc' ? 60_000 : 5000)
    try {
      await started
    } catch (error) {
      child.kill()
      throw error
    } finally {
      clearTimeout(timer)
    }
    child.stdin.on('error', () => undefined)
    return {
      write: line => void child.stdin.write(line + '\n'),
      lines,
      close: () => {
        child.stdin.end()
        child.kill()
      },
    }
  }

  async remove(id: string): Promise<void> {
    try {
      await this.exec(['rm', '--force', id])
    } catch (error) {
      if (!(error instanceof Error && error.message.endsWith(`No such container: ${id}`)))
        throw error
    }
  }
}
