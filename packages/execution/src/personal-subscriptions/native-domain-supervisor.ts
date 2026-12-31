import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import type { PersonalRunOwner } from './workspace-broker.js'
import type { NativeProcessLauncher, NativeProcessOptions } from './private-child.js'

/** External infrastructure attests the actual owner-specific execution boundary, not a user or ENV flag. */
export interface PrivateDomainBoundary {
  verify(owner: Readonly<PersonalRunOwner>, home: string, signal: AbortSignal): Promise<boolean>
  /** Launch inside the attested member domain. Host-local spawn is not a production fallback. */
  launch(
    owner: Readonly<PersonalRunOwner>,
    options: NativeProcessOptions,
  ): ReturnType<NativeProcessLauncher>
  /** Stop the private native login terminal and every process in this domain; false means uncertain. */
  stop(owner: Readonly<PersonalRunOwner>, home: string): Promise<boolean>
}

export interface PrivateNativeDomainLease {
  readonly owner: Readonly<PersonalRunOwner>
  readonly home: string
  verifyIsolation(signal: AbortSignal): Promise<boolean>
  readonly launch: NativeProcessLauncher
  dispose(): Promise<void>
  /** Only after confirmed provider revocation (or proof sign-in was never attempted). */
  confirmCleanup(): Promise<void>
}

function memberKey(owner: PersonalRunOwner) {
  return JSON.stringify([owner.teamId, owner.userId, owner.provider])
}

function contains(parent: string, child: string) {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path))
}

async function privateDirectory(path: string) {
  if (!isAbsolute(path) || (await realpath(path)) !== path)
    throw new Error('Private domain path refused')
  const stat = await lstat(path)
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || process.getuid?.() !== stat.uid)
    throw new Error('Private domain ownership refused')
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid }
}

type Identity = Awaited<ReturnType<typeof privateDirectory>>
interface BoundDirectory {
  readonly path: string
  readonly identity: Identity
}
interface ReservedPaths {
  readonly root: BoundDirectory
  readonly lock: BoundDirectory
  readonly home: BoundDirectory
}

async function stillOwned(dir: BoundDirectory) {
  const stat = await privateDirectory(dir.path)
  return (
    stat.dev === dir.identity.dev && stat.ino === dir.identity.ino && stat.uid === dir.identity.uid
  )
}

async function boundDirectory(path: string): Promise<BoundDirectory> {
  return { path, identity: await privateDirectory(path) }
}

async function createLock(root: BoundDirectory, owner: PersonalRunOwner) {
  const path = join(
    root.path,
    'lease-' + createHash('sha256').update(memberKey(owner)).digest('hex'),
  )
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined
    throw new Error('Private domain unavailable')
  }
  return boundDirectory(path).catch(() => {
    throw new Error('Private domain cleanup unconfirmed')
  })
}

async function allocateHome(root: BoundDirectory, lock: BoundDirectory): Promise<ReservedPaths> {
  try {
    if (!(await stillOwned(root))) throw new Error('Private domain root changed')
    const path = await mkdtemp(join(root.path, 'member-'))
    await chmod(path, 0o700)
    const home = await boundDirectory(path)
    await writeFile(join(lock.path, 'home'), basename(path), { mode: 0o600, flag: 'wx' })
    return { root, lock, home }
  } catch {
    // A durable lock was created: preserve quarantine even if allocation was interrupted.
    throw new Error('Private domain cleanup unconfirmed')
  }
}

async function reserve(
  rootPath: string,
  owner: PersonalRunOwner,
  workspaceDir: string,
  signal: AbortSignal,
) {
  let root: BoundDirectory
  try {
    root = await boundDirectory(rootPath)
    const workspace = await realpath(workspaceDir)
    if (contains(rootPath, workspace) || contains(workspace, rootPath))
      throw new Error('Private domain overlaps workspace')
  } catch {
    throw new Error('Private domain unavailable')
  }
  if (signal.aborted) return undefined
  // Exclusive mkdir is atomic across processes; unlike an in-memory registry it survives a restart.
  const lock = await createLock(root, owner)
  return lock ? allocateHome(root, lock) : undefined
}

async function absent(path: string) {
  try {
    await lstat(path)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

function deferredVoid() {
  let resolve!: () => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<void>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

const cleanupWaitMs = 15_000

async function beforeCleanupDeadline(operation: Promise<boolean>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), cleanupWaitMs)
        timer.unref()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

class NativeDomainLease implements PrivateNativeDomainLease {
  private closing: Promise<void> | undefined
  private releasing: Promise<void> | undefined
  private readonly pending = new Set<Promise<void>>()
  private readonly admission = new AbortController()
  private sealed = false
  readonly home: string

  constructor(
    readonly owner: Readonly<PersonalRunOwner>,
    private readonly paths: ReservedPaths,
    private readonly boundary: PrivateDomainBoundary,
  ) {
    this.home = paths.home.path
  }

  private async pathsMatch() {
    return (
      (await stillOwned(this.paths.root)) &&
      (await stillOwned(this.paths.lock)) &&
      (await stillOwned(this.paths.home))
    )
  }

  private active(signal: AbortSignal) {
    return !signal.aborted && !this.sealed
  }

  readonly verifyIsolation = async (signal: AbortSignal) => {
    try {
      return (
        this.active(signal) &&
        (await this.pathsMatch()) &&
        this.active(signal) &&
        (await this.boundary.verify(this.owner, this.home, signal)) &&
        this.active(signal) &&
        (await this.pathsMatch()) &&
        this.active(signal)
      )
    } catch {
      return false
    }
  }

  readonly launch: NativeProcessLauncher = async options => {
    if (this.sealed) throw new Error('Private native launch refused')
    // Register before *any* await; disposal seals synchronously and waits on this admission.
    const pending = deferredVoid()
    this.pending.add(pending.promise)
    try {
      const request = Object.freeze({
        ...options,
        args: Object.freeze([...options.args]),
        signal: AbortSignal.any([options.signal, this.admission.signal]),
      })
      return await this.launchAdmitted(request)
    } finally {
      this.pending.delete(pending.promise)
      pending.resolve()
    }
  }

  private async launchAdmitted(request: NativeProcessOptions) {
    if (
      request.home !== this.home ||
      request.provider !== this.owner.provider ||
      !(await this.verifyIsolation(request.signal)) ||
      this.sealed ||
      request.signal.aborted
    )
      throw new Error('Private native launch refused')
    // No asynchronous gap between the last sealing check and the tracked boundary call.
    const child = await this.boundary.launch(this.owner, request)
    if (this.sealed || request.signal.aborted) {
      await child.terminate()
      throw new Error('Private native launch refused')
    }
    return child
  }

  private async closeDomain() {
    // Even when a boundary ignores cancellation, retain the durable lock and home if launch
    // admission cannot be settled. A late returned process is terminated by launchAdmitted.
    const settled = await beforeCleanupDeadline(Promise.all([...this.pending]).then(() => true))
    const stopped = await beforeCleanupDeadline(this.boundary.stop(this.owner, this.home))
    if (!settled || !stopped || !(await this.pathsMatch()))
      throw new Error('Private domain cleanup unconfirmed')
    await rm(this.home, { recursive: true, force: false })
    if (!(await absent(this.home))) throw new Error('Private domain removal not confirmed')
  }

  readonly dispose = (): Promise<void> => {
    if (!this.closing) {
      this.sealed = true
      const result = deferredVoid()
      this.closing = result.promise
      this.admission.abort()
      void this.closeDomain().then(result.resolve, result.reject)
    }
    return this.closing
  }

  readonly confirmCleanup = (): Promise<void> => {
    if (!this.releasing) {
      const result = deferredVoid()
      this.releasing = result.promise
      void this.releaseLock().then(result.resolve, result.reject)
    }
    return this.releasing
  }

  private async releaseLock() {
    await this.dispose()
    if (!(await stillOwned(this.paths.root)) || !(await stillOwned(this.paths.lock)))
      throw new Error('Private domain lock cleanup unconfirmed')
    await rm(this.paths.lock.path, { recursive: true, force: false })
  }
}

/** Per-member/provider leases within a deployed supervisor. No global login reuse or secret retention. */
export class NativeDomainSupervisor {
  constructor(
    private readonly root: string,
    private readonly boundary: PrivateDomainBoundary,
  ) {}

  async acquire(
    request: PersonalRunOwner,
    workspaceDir: string,
    signal: AbortSignal,
  ): Promise<PrivateNativeDomainLease | undefined> {
    const owner = Object.freeze({ ...request })
    if (signal.aborted) return undefined
    const paths = await reserve(this.root, owner, workspaceDir, signal)
    if (!paths) return undefined
    const lease = new NativeDomainLease(owner, paths, this.boundary)
    if (await lease.verifyIsolation(signal))
      return Object.freeze({
        owner,
        home: lease.home,
        verifyIsolation: lease.verifyIsolation,
        launch: lease.launch,
        dispose: lease.dispose,
        confirmCleanup: lease.confirmCleanup,
      })
    await lease.confirmCleanup()
    return undefined
  }
}
