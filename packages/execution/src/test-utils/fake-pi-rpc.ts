import { AsyncQueue } from '../managed-agents/async-queue.js'
import {
  type ContainerInspect,
  type DockerRuntime,
  type RpcStdio,
} from '../docker-pi/docker-lifecycle.js'

/**
 * Scripted fake `pi --mode rpc`: a prompt/follow-up echoes back as a `text_delta`;
 * `settle()` ends the turn, `crash()` breaks the stream; an `abort` settles it
 * as aborted. Records every command sent.
 */
export class FakePiRpc implements RpcStdio {
  readonly commands: Array<{ type?: string; message?: unknown }> = []
  closed = false
  private readonly queue = new AsyncQueue<string>()
  readonly lines: AsyncIterable<string> = this.queue

  write(line: string): void {
    const cmd = JSON.parse(line) as { type?: string; message?: unknown }
    this.commands.push(cmd)
    if (cmd.type === 'prompt' || cmd.type === 'follow_up') {
      this.emit({ type: 'response', command: cmd.type, success: true })
      this.emit({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: `echo: ${String(cmd.message)}` },
      })
    } else if (cmd.type === 'abort') {
      this.emit({ type: 'agent_settled', aborted: true })
    }
  }

  emit(record: Record<string, unknown>): void {
    this.queue.push(JSON.stringify(record))
  }

  settle(): void {
    this.emit({ type: 'agent_settled', aborted: false })
  }

  crash(): void {
    this.queue.end()
  }

  close(): void {
    this.closed = true
    this.queue.end()
  }
}

/** Parse the `docker create` argv back into the facts a real `inspect` would report. */
function inspectFromArgs(args: readonly string[]): ContainerInspect {
  const all = (flag: string): string[] =>
    args.flatMap((a, i) => (a === flag && args[i + 1] !== undefined ? [args[i + 1] as string] : []))
  const one = (flag: string): string => all(flag)[0] ?? ''
  return {
    unsafeSettings: [],
    networkMode: one('--network'),
    readonlyRootfs: args.includes('--read-only'),
    capDrop: all('--cap-drop'),
    securityOpt: all('--security-opt'),
    user: one('--user'),
    memoryBytes: Number(one('--memory')) || 0,
    pidsLimit: Number(one('--pids-limit')) || 0,
    nanoCpus: (Number(one('--cpus')) || 0) * 1e9,
    binds: all('--mount').map(mount => {
      const [, src, dst, mode] = mount.split(',')
      return `${src!.slice(4)}:${dst!.slice(4)}:${mode === 'readonly' ? 'ro' : 'rw'}`
    }),
    env: all('--env'),
  }
}

/**
 * In-memory Docker runtime: each created container gets a `FakePiRpc`. `inspect`
 * reflects the real `create` argv (so the self-test judges the real profile),
 * with injectable failures and a tamper hook for self-test failure.
 */
export class FakeDockerRuntime implements DockerRuntime {
  readonly created: Array<{ id: string; args: readonly string[] }> = []
  readonly removed: string[] = []
  readonly pis = new Map<string, FakePiRpc>()
  pingError: Error | undefined
  createError: Error | undefined
  attachError: Error | undefined
  tamper: ((inspect: ContainerInspect) => ContainerInspect) | undefined
  private counter = 0

  async ping(): Promise<void> {
    if (this.pingError !== undefined) throw this.pingError
  }

  async create(args: readonly string[]): Promise<string> {
    if (this.createError !== undefined) throw this.createError
    const id = `fake-container-${++this.counter}`
    this.created.push({ id, args })
    this.pis.set(id, new FakePiRpc())
    return id
  }

  async inspect(id: string): Promise<ContainerInspect> {
    const found = this.created.find(c => c.id === id)
    if (found === undefined) throw new Error(`no such container: ${id}`)
    const real = inspectFromArgs(found.args)
    return this.tamper === undefined ? real : this.tamper(real)
  }

  async startIdle(_id: string): Promise<void> {}
  async verifyIsolation(_id: string): Promise<void> {}
  /** Containers whose processes were ended, in order. */
  readonly quiesced: string[] = []
  quiesceError: Error | undefined
  readonly commands = new Map<string, readonly string[]>()

  async quiesce(id: string): Promise<void> {
    this.quiesced.push(id)
    if (this.quiesceError !== undefined) throw this.quiesceError
    this.pis.get(id)?.close()
  }

  async attach(id: string, command: readonly string[]): Promise<RpcStdio> {
    this.commands.set(id, command)
    if (this.attachError !== undefined) throw this.attachError
    const current = this.pis.get(id)
    if (current === undefined) throw new Error(`no such container: ${id}`)
    // The next run of a kept container gets a pi of its own.
    const pi = current.closed ? new FakePiRpc() : current
    this.pis.set(id, pi)
    return pi
  }

  async remove(id: string): Promise<void> {
    this.removed.push(id)
    this.pis.get(id)?.close()
  }

  /** Containers created and not removed. */
  get running(): string[] {
    return this.created.map(c => c.id).filter(id => !this.removed.includes(id))
  }
}

export const fakeProxySockets = [
  { hostPath: '/run/cred.sock', containerPath: '/run/cred.sock' },
  { hostPath: '/run/model.sock', containerPath: '/run/model.sock' },
]
