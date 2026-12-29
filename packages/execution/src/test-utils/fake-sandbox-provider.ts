import type {
  Restored,
  SandboxEvent,
  SandboxJob,
  SandboxJobStatus,
  SandboxProvider,
  SandboxResult,
  StartJobRequest,
} from '../sandbox-provider.js'
import { UnknownJobError } from '../sandbox-provider.js'

/**
 * A pull-based async event stream: lifecycle calls `push` events, `end` closes
 * it. Consuming with `for await` yields buffered events as they arrive and
 * completes once the job is terminal — no Docker, no Anthropic, no timers.
 */
class EventStream implements AsyncIterable<SandboxEvent> {
  private readonly buffer: SandboxEvent[] = []
  private readonly waiting: Array<(result: IteratorResult<SandboxEvent, void>) => void> = []
  private closed = false

  push(event: SandboxEvent): void {
    const resolve = this.waiting.shift()
    if (resolve !== undefined) resolve({ value: event, done: false })
    else this.buffer.push(event)
  }

  end(): void {
    this.closed = true
    let resolve = this.waiting.shift()
    while (resolve !== undefined) {
      resolve({ value: undefined, done: true })
      resolve = this.waiting.shift()
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SandboxEvent, void> {
    return {
      next: (): Promise<IteratorResult<SandboxEvent, void>> => {
        const buffered = this.buffer.shift()
        if (buffered !== undefined) return Promise.resolve({ value: buffered, done: false })
        if (this.closed) return Promise.resolve({ value: undefined, done: true })
        return new Promise(resolve => this.waiting.push(resolve))
      },
    }
  }
}

interface FakeJob {
  readonly request: StartJobRequest
  readonly inputs: string[]
  readonly stream: EventStream
  status: SandboxJobStatus
  terminal: boolean
  readonly sandboxId: string
}

/**
 * In-memory fake `SandboxProvider` (ADR-004). Exercises the full lifecycle —
 * start job, send input, events, stop, result — without Docker or Anthropic, so
 * consumers can be tested with fakes (AC-5). A started job echoes its inputs as
 * `output` events and completes when stopped or explicitly completed.
 */
export class InMemoryFakeSandboxProvider implements SandboxProvider {
  private readonly jobs = new Map<string, FakeJob>()
  private counter = 0

  /** Channels of every job started, in order — lets tests assert routing. */
  readonly startedChannels: string[] = []
  /** The kept sandbox of each thread. */
  private readonly kept = new Map<string, string>()

  async startJob(request: StartJobRequest): Promise<SandboxJob> {
    const jobId = `fake-job-${++this.counter}`
    const stream = new EventStream()
    const restored = this.restore(request)
    const continued = restored && restored.state !== 'new-sandbox'
    const sandboxId = (continued && request.keep?.resume?.sandboxId) || jobId
    const status = 'completed'
    this.jobs.set(jobId, { request, inputs: [], stream, status, terminal: false, sandboxId })
    this.startedChannels.push(request.channelId)
    stream.push({ type: 'started', jobId })
    return { jobId, ...(restored && { restored }) }
  }

  private restore({ keep, snapshot }: StartJobRequest): Restored | undefined {
    if (!keep) return undefined
    const waiting = this.kept.get(keep.key)
    this.kept.delete(keep.key)
    if (!waiting || waiting !== keep.resume?.sandboxId)
      return { state: 'new-sandbox', commit: 'c0ffee' }
    return { state: snapshot?.agent === 'managed-agents' ? 'same-session' : 'same-sandbox' }
  }

  async sendInput(jobId: string, input: string): Promise<void> {
    const job = this.require(jobId)
    if (job.terminal) throw new Error(`job ${jobId} is not running`)
    job.inputs.push(input)
    job.stream.push({ type: 'input-received', jobId, text: input })
    job.stream.push({ type: 'output', jobId, text: `echo: ${input}` })
  }

  events(jobId: string): AsyncIterable<SandboxEvent> {
    return this.require(jobId).stream
  }

  async stop(jobId: string): Promise<void> {
    const job = this.require(jobId)
    for (const [key, id] of this.kept) if (id === job.sandboxId) this.kept.delete(key)
    if (job.terminal) return
    job.status = 'stopped'
    job.terminal = true
    job.stream.push({ type: 'stopped', jobId })
    job.stream.end()
  }

  /** Drive a job to a clean completion (test helper, not part of the contract). */
  async complete(jobId: string): Promise<void> {
    const job = this.require(jobId)
    if (job.terminal) return
    job.status = 'completed'
    job.terminal = true
    const { keep } = job.request
    if (keep && keep.minutes > 0) this.kept.set(keep.key, job.sandboxId)
    job.stream.push({ type: 'completed', jobId })
    job.stream.end()
  }

  async result(jobId: string): Promise<SandboxResult> {
    const job = this.require(jobId)
    if (!job.terminal) throw new Error(`job ${jobId} has no result yet`)
    const kept = job.status === 'completed' && (job.request.keep?.minutes ?? 0) > 0
    return {
      jobId,
      status: job.status,
      output: job.inputs.map(input => `echo: ${input}`).join('\n'),
      ...(kept && { kept: {} }),
    }
  }

  private require(jobId: string): FakeJob {
    const job = this.jobs.get(jobId)
    if (job === undefined) throw new UnknownJobError(jobId)
    return job
  }
}
