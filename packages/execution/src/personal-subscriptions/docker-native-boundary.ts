import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { promisify } from 'node:util'
import { lstat, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { isAbsolute, join, posix } from 'node:path'
import {
  localMemberMatches,
  ownedLocalTerminal,
  type LocalMemberIdentity,
} from './member-local-terminal.js'
import { dockerNativeWorker } from './docker-native-worker.js'
import type { PrivateDomainBoundary } from './native-domain-supervisor.js'
import type { NativeProcessOptions } from './private-child.js'
import { samePersonalRun, type PersonalRunOwner } from './workspace-broker.js'
import type { PrivateCodexProcess } from './codex-broker-run.js'

const exec = promisify(execFile)
const digest = /^sha256:[a-f0-9]{64}$/
const containerId = /^[a-f0-9]{64}$/
const label = 'com.footag.private-native-domain'
const commandEnvironment = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/nonexistent',
  DOCKER_CONFIG: '/nonexistent',
}
const daemon = ['--host', 'unix:///var/run/docker.sock']
const memory = '268435456'
const tmpfs = '/tmp:rw,nosuid,nodev,mode=1777'

export interface DockerNativeBoundaryConfig {
  readonly image: string
  readonly binaries: Readonly<Partial<Record<PersonalRunOwner['provider'], string>>>
  /** Only a pre-provisioned owner-bound Unix egress socket; no direct container networking. */
  readonly egress: 'none' | 'unix-egress'
  /** Trusted owner-bound factory must create the 0600 private proxy socket, not grant direct networking. */
  readonly openEgress?: (
    owner: PersonalRunOwner,
    home: string,
    signal: AbortSignal,
  ) => Promise<() => Promise<void>>
  readonly dockerBinary?: string
  /** Only a dedicated member-owned Linux host may enable direct attached native login. */
  readonly localMember?: LocalMemberIdentity
  /** The shared transport proves the member before lending a native terminal descriptor. */
  readonly sharedClaudeTerminal?: (owner: PersonalRunOwner, id: string) => ReturnType<typeof spawn>
}
interface NativeLogin {
  readonly ready: () => boolean
  readonly start: (id: string) => ReturnType<typeof spawn>
}
function validTerminalConfig(config: DockerNativeBoundaryConfig, docker: string) {
  return !config.sharedClaudeTerminal || (!config.localMember && docker === '/usr/bin/docker')
}
interface HomeIdentity {
  readonly dev: string
  readonly ino: string
}
interface Domain {
  readonly owner: PersonalRunOwner
  readonly home: string
  identity?: HomeIdentity
  readonly key: string
  readonly ids: Set<string>
  readonly pending: Set<Promise<unknown>>
  readonly removals: Map<string, Promise<boolean>>
  ready: Promise<boolean>
  closeEgress?: () => Promise<void>
  egressUnknown: boolean
  egressClosed?: Promise<boolean>
  stopping?: Promise<boolean>
  sealed: boolean
  loginStarted?: true
}
interface Profile {
  readonly home: string
  readonly identity: HomeIdentity
  readonly user: string
  readonly image: string
  readonly provider: string
  readonly binary: string
  readonly egress: string
  readonly key: string
  readonly login?: true
}

function domainKey(owner: PersonalRunOwner, home: string) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        owner.teamId,
        owner.userId,
        owner.accountId,
        owner.channelId,
        owner.provider,
        owner.runId,
        home,
      ]),
    )
    .digest('hex')
}
function safePath(path: string) {
  return (
    isAbsolute(path) &&
    path !== '/' &&
    posix.normalize(path) === path &&
    !/[:,"]/.test(path) &&
    ![...path].some(c => c.charCodeAt(0) < 32) &&
    !path.includes('docker.sock')
  )
}
async function ownedHome(path: string, uid: number): Promise<HomeIdentity | undefined> {
  const info = await lstat(path, { bigint: true })
  if (
    !safePath(path) ||
    (await realpath(path)) !== path ||
    !info.isDirectory() ||
    info.uid !== BigInt(uid) ||
    (info.mode & 0o077n) !== 0n
  )
    return undefined
  return { dev: info.dev.toString(), ino: info.ino.toString() }
}
function sameHome(a: HomeIdentity | undefined, b: HomeIdentity) {
  return a?.dev === b.dev && a.ino === b.ino
}
async function ownedEgress(home: string, uid: number) {
  const info = await lstat(join(home, 'provider-egress.sock'))
  return info.isSocket() && info.uid === uid && (info.mode & 0o077) === 0
}

function createArgs(p: Profile) {
  return [
    'create',
    '--pull=never',
    '--no-healthcheck',
    '--log-driver',
    'none',
    '--ipc',
    'private',
    '--cgroupns',
    'private',
    '-i',
    ...(p.login ? ['-t'] : []),
    '--network',
    'none',
    '--user',
    p.user,
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '128',
    '--memory',
    memory,
    '--cpus',
    '1',
    '--tmpfs',
    tmpfs,
    '--workdir',
    p.home,
    '--label',
    `${label}=${p.key}`,
    '--mount',
    `type=bind,src=${p.home},dst=${p.home},bind-recursive=disabled,bind-propagation=rprivate`,
    '--entrypoint',
    '/usr/local/bin/node',
    p.image,
    '-e',
    dockerNativeWorker,
    p.provider,
    p.binary,
    p.egress,
    p.identity.dev,
    p.identity.ino,
    ...(p.login ? ['member-login'] : []),
  ]
}
interface Inspect {
  Id: string
  Image: string
  State: { Running: boolean }
  Config: {
    User: string
    Tty: boolean
    OpenStdin: boolean
    WorkDir?: string
    WorkingDir: string
    Entrypoint: string[]
    Cmd: string[]
    Env: string[]
    Labels: Record<string, string>
    Healthcheck?: { Test: string[] }
  }
  HostConfig: {
    NetworkMode: string
    Privileged: boolean
    ReadonlyRootfs: boolean
    CapDrop: string[]
    CapAdd?: string[]
    SecurityOpt: string[]
    PidsLimit: number
    Memory: number
    NanoCpus: number
    PidMode: string
    IpcMode: string
    CgroupnsMode: string
    LogConfig: { Type: string }
    Devices?: unknown[]
    DeviceRequests?: unknown[]
    Tmpfs: Record<string, string>
    Mounts: {
      Type: string
      Source: string
      Target: string
      BindOptions?: { NonRecursive: boolean; Propagation: string }
    }[]
    PortBindings?: Record<string, unknown>
    Binds?: unknown[]
  }
  Mounts: { Type: string; Source: string; Destination: string; RW: boolean; Propagation: string }[]
}
function equal(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b)
}
function profileCommand(p: Profile, c: Inspect['Config']) {
  return (
    equal(c.Entrypoint, ['/usr/local/bin/node']) &&
    equal(c.Cmd, [
      '-e',
      dockerNativeWorker,
      p.provider,
      p.binary,
      p.egress,
      p.identity.dev,
      p.identity.ino,
      ...(p.login ? ['member-login'] : []),
    ]) &&
    c.Tty === !!p.login &&
    c.OpenStdin === true &&
    c.Labels[label] === p.key &&
    (!c.Healthcheck || equal(c.Healthcheck.Test, ['NONE'])) &&
    c.Env.every(e => /^(PATH|NODE_VERSION|YARN_VERSION)=/.test(e))
  )
}
function profileConfig(p: Profile, i: Inspect) {
  return (
    i.Image === p.image &&
    !i.State.Running &&
    i.Config.User === p.user &&
    i.Config.WorkingDir === p.home &&
    profileCommand(p, i.Config) &&
    i.HostConfig.NetworkMode === 'none'
  )
}
function profileNamespaces(h: Inspect['HostConfig']) {
  return (
    !h.PidMode &&
    h.IpcMode === 'private' &&
    h.CgroupnsMode === 'private' &&
    !h.Devices?.length &&
    !h.DeviceRequests?.length &&
    !Object.keys(h.PortBindings ?? {}).length
  )
}
function profileLimits(h: Inspect['HostConfig']) {
  return (
    h.PidsLimit === 128 &&
    h.Memory === Number(memory) &&
    h.NanoCpus === 1_000_000_000 &&
    h.LogConfig.Type === 'none' &&
    equal(Object.keys(h.Tmpfs), ['/tmp']) &&
    h.Tmpfs['/tmp'] === 'rw,nosuid,nodev,mode=1777'
  )
}
function profileIsolation(i: Inspect) {
  const h = i.HostConfig
  return (
    h.Privileged === false &&
    h.ReadonlyRootfs === true &&
    equal(h.CapDrop, ['ALL']) &&
    !h.CapAdd?.length &&
    equal(h.SecurityOpt, ['no-new-privileges']) &&
    !h.Binds?.length &&
    profileNamespaces(h) &&
    profileLimits(h)
  )
}
function configuredMount(p: Profile, h: Inspect['HostConfig']) {
  const [m] = h.Mounts
  return (
    h.Mounts.length === 1 &&
    m?.Type === 'bind' &&
    m.Source === p.home &&
    m.Target === p.home &&
    m.BindOptions?.NonRecursive === true &&
    m.BindOptions.Propagation === 'rprivate'
  )
}
function profileMount(p: Profile, i: Inspect) {
  const mounts = i.Mounts.filter(m => !(m.Type === 'tmpfs' && m.Destination === '/tmp'))
  const [m] = mounts
  return (
    mounts.length === 1 &&
    m?.Type === 'bind' &&
    m.Source === p.home &&
    m.Destination === p.home &&
    m.RW === true &&
    m.Propagation === 'rprivate' &&
    configuredMount(p, i.HostConfig)
  )
}
function verifiedProfile(p: Profile, raw: string, id: string) {
  try {
    const [i] = JSON.parse(raw) as Inspect[]
    return i?.Id === id && profileConfig(p, i) && profileIsolation(i) && profileMount(p, i)
  } catch {
    return false
  }
}

/** Linux-only independent Docker domain. Not registered in service production composition. */
export class DockerNativeBoundary implements PrivateDomainBoundary {
  private readonly domains = new Map<string, Domain>()
  private readonly docker: string
  private readonly uid = process.getuid?.() ?? 0
  private readonly gid = process.getgid?.() ?? 0
  private readonly config: DockerNativeBoundaryConfig
  constructor(config: DockerNativeBoundaryConfig) {
    this.config = Object.freeze({
      ...config,
      binaries: Object.freeze({ ...config.binaries }),
      ...(config.localMember && { localMember: Object.freeze({ ...config.localMember }) }),
    })
    this.docker = config.dockerBinary ?? '/usr/bin/docker'
    if (
      !digest.test(config.image) ||
      !validTerminalConfig(config, this.docker) ||
      !safePath(this.docker) ||
      (config.egress === 'unix-egress' && !config.openEgress) ||
      Object.values(config.binaries).some(b => !b || !safePath(b))
    )
      throw Error('Private native boundary configuration refused')
  }
  private async trustedDocker() {
    const info = await lstat(this.docker)
    return (
      info.isFile() &&
      info.uid === 0 &&
      (info.mode & 0o022) === 0 &&
      (await realpath(this.docker)) === this.docker
    )
  }
  private async command(args: readonly string[]) {
    if (!(await this.trustedDocker())) throw Error('Private native Docker executable refused')
    return (
      await exec(this.docker, [...daemon, ...args], {
        env: commandEnvironment,
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
      })
    ).stdout.trim()
  }
  private profile(domain: Domain, binary: string, login?: true): Profile {
    if (!domain.identity) throw Error('Private native domain identity refused')
    return {
      home: domain.home,
      identity: domain.identity,
      user: `${this.uid}:${this.gid}`,
      image: this.config.image,
      provider: domain.owner.provider,
      binary,
      egress: this.config.egress,
      key: domain.key,
      ...(login && { login }),
    }
  }
  private async localCheck(home: string) {
    if (
      process.platform !== 'linux' ||
      this.uid <= 0 ||
      this.gid <= 0 ||
      (await this.command(['image', 'inspect', '--format', '{{.Id}}', this.config.image])) !==
        this.config.image
    )
      return undefined
    return ownedHome(home, this.uid)
  }
  private async initialize(domain: Domain, signal: AbortSignal) {
    if (domain.sealed || signal.aborted || !this.config.binaries[domain.owner.provider])
      return false
    const identity = await this.localCheck(domain.home)
    if (!identity || domain.sealed || signal.aborted) return false
    domain.identity = identity
    return this.initializeEgress(domain, signal)
  }
  private async initializeEgress(domain: Domain, signal: AbortSignal) {
    if (this.config.egress === 'none') return true
    if (!this.config.openEgress || domain.sealed || signal.aborted) return false
    domain.egressUnknown = true
    domain.closeEgress = await this.config.openEgress(domain.owner, domain.home, signal)
    domain.egressUnknown = false
    return !domain.sealed && !signal.aborted && (await ownedEgress(domain.home, this.uid))
  }
  private record(owner: PersonalRunOwner, home: string): Domain {
    return {
      owner: Object.freeze({ ...owner }),
      home,
      key: domainKey(owner, home),
      ids: new Set(),
      pending: new Set(),
      removals: new Map(),
      sealed: false,
      egressUnknown: false,
      ready: Promise.resolve(false),
    }
  }
  private domainFor(owner: PersonalRunOwner, home: string, signal: AbortSignal) {
    const old = this.domains.get(home)
    if (old) return old
    // Reserve ownership synchronously *before* local image/home checks or egress setup can await.
    const domain = this.record(owner, home)
    let finish!: (value: boolean) => void
    domain.ready = new Promise<boolean>(resolve => {
      finish = resolve
    })
    this.domains.set(home, domain)
    void this.initialize(domain, signal).then(finish, () => finish(false))
    return domain
  }
  private activeDomain(domain: Domain, owner: PersonalRunOwner, signal: AbortSignal) {
    return !domain.sealed && samePersonalRun(domain.owner, owner) && !signal.aborted
  }
  private async egressReady(home: string) {
    return this.config.egress === 'none' || (await ownedEgress(home, this.uid))
  }
  async verify(owner: PersonalRunOwner, home: string, signal: AbortSignal) {
    try {
      if (this.config.localMember && !localMemberMatches(this.config.localMember, owner))
        return false
      const domain = this.domainFor(owner, home, signal)
      return await this.verifyReady(domain, owner, signal)
    } catch {
      return false
    }
  }
  private async verifyReady(domain: Domain, owner: PersonalRunOwner, signal: AbortSignal) {
    if (
      !this.activeDomain(domain, owner, signal) ||
      !(await domain.ready) ||
      !this.activeDomain(domain, owner, signal) ||
      !domain.identity
    )
      return false
    if (
      !sameHome(await this.localCheck(domain.home), domain.identity) ||
      !this.activeDomain(domain, owner, signal)
    )
      return false
    return (await this.egressReady(domain.home)) && this.activeDomain(domain, owner, signal)
  }
  async launch(
    owner: PersonalRunOwner,
    options: NativeProcessOptions,
  ): Promise<PrivateCodexProcess> {
    const domain = this.domains.get(options.home)
    if (
      !domain ||
      domain.sealed ||
      !samePersonalRun(domain.owner, owner) ||
      owner.provider !== options.provider ||
      options.binary !== this.config.binaries[owner.provider] ||
      !(await this.verify(owner, options.home, options.signal)) ||
      domain.sealed
    )
      throw Error('Private native domain launch refused')
    const pending = this.createAndAttach(domain, options)
    domain.pending.add(pending)
    try {
      return await pending
    } finally {
      domain.pending.delete(pending)
    }
  }
  /** Native login takes place on the owner's dedicated machine through a local terminal. */
  async loginMemberClaude(owner: PersonalRunOwner, home: string, signal: AbortSignal) {
    const member = this.config.localMember
    if (!member || !localMemberMatches(member, owner) || !ownedLocalTerminal(member)) return false
    return this.loginClaude(owner, home, signal, {
      ready: () => ownedLocalTerminal(member),
      start: id =>
        spawn(this.docker, [...daemon, 'start', '-ai', id], {
          env: commandEnvironment,
          stdio: 'inherit',
        }),
    })
  }
  async loginSharedClaude(owner: PersonalRunOwner, home: string, signal: AbortSignal) {
    const terminal = this.config.sharedClaudeTerminal
    if (!terminal) return false
    return this.loginClaude(owner, home, signal, {
      ready: () => true,
      start: id => terminal(owner, id),
    })
  }
  private async loginClaude(
    owner: PersonalRunOwner,
    home: string,
    signal: AbortSignal,
    terminal: NativeLogin,
  ) {
    const domain = this.domains.get(home)
    const binary = this.config.binaries['claude-code']
    if (
      owner.provider !== 'claude-code' ||
      !binary ||
      !domain ||
      !(await this.verify(owner, home, signal)) ||
      !this.activeDomain(domain, owner, signal) ||
      domain.loginStarted
    )
      return false
    domain.loginStarted = true
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)])
    const pending = this.createLogin(domain, binary, bounded, terminal)
    domain.pending.add(pending)
    try {
      return await pending
    } finally {
      domain.pending.delete(pending)
    }
  }
  private async createLogin(
    domain: Domain,
    binary: string,
    signal: AbortSignal,
    terminal: NativeLogin,
  ) {
    const p = this.profile(domain, binary, true)
    const id = await this.command(createArgs(p))
    if (!containerId.test(id)) throw Error('Private native container ID refused')
    domain.ids.add(id)
    try {
      if (
        !(await this.verifyCreated(domain, p, id, signal)) ||
        !(await this.trustedDocker()) ||
        domain.sealed ||
        signal.aborted ||
        !terminal.ready()
      )
        return false
      return await this.attachLogin(domain, id, signal, terminal.start)
    } finally {
      await this.confirmRemovedLogin(domain, id)
    }
  }
  private async confirmRemovedLogin(domain: Domain, id: string) {
    if (!(await this.remove(domain, id))) throw Error('Private native terminal cleanup unconfirmed')
  }
  private async attachLogin(
    domain: Domain,
    id: string,
    signal: AbortSignal,
    start: (id: string) => ReturnType<typeof spawn>,
  ) {
    const child = start(id)
    const wait = new Promise<number>(resolve => {
      child.once('error', () => resolve(1))
      child.once('close', code => resolve(code ?? 1))
    })
    const abort = () => {
      void this.remove(domain, id)
        .finally(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
        })
        .catch(() => undefined)
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    try {
      return (await wait) === 0 && !signal.aborted && !domain.sealed
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
  private async verifyCreated(domain: Domain, p: Profile, id: string, signal: AbortSignal) {
    return (
      !domain.sealed &&
      !signal.aborted &&
      verifiedProfile(p, await this.command(['inspect', id]), id) &&
      sameHome(await ownedHome(domain.home, this.uid), p.identity) &&
      !domain.sealed &&
      !signal.aborted
    )
  }
  private async createAndAttach(domain: Domain, options: NativeProcessOptions) {
    const p = this.profile(domain, options.binary)
    const id = await this.command(createArgs(p))
    if (!containerId.test(id)) throw Error('Private native container ID refused')
    domain.ids.add(id)
    try {
      if (!(await this.verifyCreated(domain, p, id, options.signal)))
        throw Error('Private native container profile refused')
      if (!(await this.trustedDocker()) || domain.sealed || options.signal.aborted)
        throw Error('Private native Docker launch refused')
      const child = spawn(this.docker, [...daemon, 'start', '-ai', id], {
        env: commandEnvironment,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      return this.attach(domain, id, child, options)
    } catch {
      await this.remove(domain, id)
      throw Error('Private native container refused')
    }
  }
  private attach(
    domain: Domain,
    id: string,
    child: ChildProcessWithoutNullStreams,
    options: NativeProcessOptions,
  ) {
    const wait = new Promise<number>(resolve => {
      child.once('error', () => resolve(1))
      child.once('close', code => resolve(code ?? 1))
    })
    child.stdin.on('error', () => undefined)
    child.stderr.resume()
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let stopping: Promise<void> | undefined
    const terminate = () =>
      (stopping ??= (async () => {
        if (!(await this.remove(domain, id)))
          throw Error('Private native container cleanup unconfirmed')
      })())
    const abort = () => {
      void terminate().catch(() => undefined)
    }
    options.signal.addEventListener('abort', abort, { once: true })
    void wait.then(() => options.signal.removeEventListener('abort', abort))
    child.stdin.write(
      JSON.stringify({
        args: options.args,
        prompt: options.prompt,
        codexToken: options.codexToken,
      }) + '\n',
    )
    if (options.signal.aborted) abort()
    return {
      lines,
      write: (line: string) => {
        child.stdin.write(line + '\n')
      },
      close: () => {
        child.stdin.end()
      },
      wait: () => wait,
      terminate,
    }
  }
  private remove(domain: Domain, id: string) {
    const previous = domain.removals.get(id)
    if (previous) return previous
    const removal = this.removeAndVerify(domain, id)
    domain.removals.set(id, removal)
    void removal.then(removed => {
      if (!removed) domain.removals.delete(id)
    })
    return removal
  }

  private async removeAndVerify(domain: Domain, id: string) {
    try {
      await this.command(['rm', '-f', '-v', id])
    } catch {
      /* verify independently */
    }
    try {
      const remaining = await this.command([
        'container',
        'ls',
        '-aq',
        '--no-trunc',
        '--filter',
        `id=${id}`,
      ])
      if (remaining !== '') return false
      domain.ids.delete(id)
      return true
    } catch {
      return false
    }
  }
  private async residual(key: string) {
    return this.command([
      'container',
      'ls',
      '-aq',
      '--no-trunc',
      '--filter',
      `label=${label}=${key}`,
    ])
  }
  stop(owner: PersonalRunOwner, home: string): Promise<boolean> {
    const domain = this.domains.get(home)
    if (!domain) {
      // Daemon inventory absence cannot establish custody of an unknown terminal/egress lease.
      // Seal this owner/home immediately so a future verification cannot create a new domain.
      const tombstone = this.record(owner, home)
      tombstone.sealed = true
      tombstone.stopping = Promise.resolve(false)
      this.domains.set(home, tombstone)
      return tombstone.stopping
    }
    if (!samePersonalRun(domain.owner, owner)) return Promise.resolve(false)
    if (!domain.stopping) {
      domain.sealed = true
      domain.stopping = this.stopDomain(domain).catch(() => false)
    }
    return domain.stopping
  }
  private async stopDomain(domain: Domain) {
    // No new process or egress admission after sealing; wait for a late create to settle.
    await domain.ready
    domain.egressClosed ??= (async () => {
      try {
        if (domain.egressUnknown) return false
        await domain.closeEgress?.()
        return true
      } catch {
        return false
      }
    })()
    // An attached terminal is itself pending until its container exits. Remove first, not after waiting.
    const initialRemoval = await Promise.all([...domain.ids].map(id => this.remove(domain, id)))
    if (initialRemoval.some(ok => !ok)) {
      await domain.egressClosed
      return false
    }
    await Promise.allSettled([...domain.pending])
    const removed = await Promise.all([...domain.ids].map(id => this.remove(domain, id)))
    if (removed.some(x => !x) || (await this.residual(domain.key)) || !(await domain.egressClosed))
      return false
    // Keep an owner-bound sealed tombstone and exact stop result for this process lifetime.
    delete domain.closeEgress
    domain.removals.clear()
    return true
  }
}
