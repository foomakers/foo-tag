import type {
  ChannelMessage,
  RunCheckpoint,
  RunCheckpointRepository,
  ThreadKey,
} from '@learnn/shared'
import type { Continuation } from '@learnn/execution'
import { conversationGroup, type Queue } from './queue.js'

export interface RunControlDeps {
  checkpoints: RunCheckpointRepository
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  pollMs?: number
}

export interface Invocation {
  /** The message whose thread the run serves. */
  message: ChannelMessage
  /** When this invocation must hand the run over. */
  deadlineAt: number
  /** Continuing run: what the previous invocations stored. */
  resumed?: RunCheckpoint
}

type SavedRun = Parameters<Continuation['save']>[0]

/** A run keeps its id, and where it began in its session, across invocations. */
function identityOf(state: SavedRun, previous?: RunCheckpoint) {
  const run = previous ?? state
  const { from, oneShot } = run
  const runId = 'runId' in run ? run.runId : `run-${run.jobId ?? run.sessionId}`
  return { runId, ...(from !== undefined && { from }), ...(oneShot && { oneShot }) }
}

/**
 * The provider's view of one invocation (batch 1, one at a time per container): when to hand the
 * run over, which tools are already answered, and where the checkpoint goes. A yield is recorded in
 * `yielded` so the worker enqueues the continuation once the invocation's own work is done.
 */
export class RunControl implements Continuation {
  readonly pollMs?: number
  readonly sleep?: (ms: number) => Promise<void>
  /** The run's progress message, so a later invocation updates it in place. */
  progressTs: string | undefined
  /** Set when the run handed over during this invocation. */
  yielded: RunCheckpoint | undefined
  private readonly now: () => number
  private current: Invocation | undefined
  private startedAt = 0
  private saved: RunCheckpoint | undefined

  constructor(private readonly deps: RunControlDeps) {
    this.now = deps.now ?? Date.now
    if (deps.pollMs !== undefined) this.pollMs = deps.pollMs
    if (deps.sleep) this.sleep = deps.sleep
  }

  get checkpoints(): RunCheckpointRepository {
    return this.deps.checkpoints
  }

  begin(invocation: Invocation): void {
    this.current = invocation
    this.yielded = undefined
    this.saved = undefined
    this.progressTs = invocation.resumed?.progressTs
    this.startedAt = invocation.resumed?.startedAt ?? this.now()
  }

  shouldYield(): boolean {
    return this.current !== undefined && this.now() >= this.current.deadlineAt
  }

  /** Whether a run of the thread, handed over by an earlier invocation, has not ended yet. */
  async isBusy({ threadTs, ...thread }: ThreadKey, maxRunMs: number): Promise<boolean> {
    const group = conversationGroup({ ...thread, threadTs, ts: threadTs })
    return (await this.checkpoints.forConversation(group)).some(
      run => run.continuation > 0 && !run.posted && this.now() - run.startedAt <= maxRunMs,
    )
  }

  answered(): readonly string[] {
    return this.current?.resumed?.answeredToolIds ?? []
  }

  async save(state: SavedRun): Promise<void> {
    const { current } = this
    if (!current) return
    const previous = current.resumed
    const checkpoint: RunCheckpoint = {
      conversation: conversationGroup(current.message),
      ...identityOf(state, previous),
      sessionId: state.sessionId,
      ...(state.cursor !== undefined && { cursor: state.cursor }),
      ...(this.progressTs !== undefined && { progressTs: this.progressTs }),
      ...(state.progressText !== undefined && { progressText: state.progressText }),
      startedAt: this.startedAt,
      continuation: (previous?.continuation ?? 0) + (state.yielded ? 1 : 0),
      answeredToolIds: state.answeredToolIds,
      ...(state.uncertain && { uncertain: state.uncertain }),
      posted: false,
    }
    await this.deps.checkpoints.put(checkpoint)
    if (state.yielded) this.yielded = checkpoint
    else this.saved = checkpoint
  }

  /** A tool answer can save progress even when the run never hands over. */
  async finish(): Promise<void> {
    const cp = this.saved
    if (cp && !this.yielded && !cp.continuation)
      await this.checkpoints.delete(cp.conversation, cp.runId)
  }
}

/** One continuation per hand-over: FIFO group = the conversation, dedup id per (run, n). */
export async function scheduleContinuation(
  queue: Queue,
  message: ChannelMessage,
  checkpoint: RunCheckpoint,
): Promise<void> {
  const { runId, continuation: n } = checkpoint
  await queue.send({
    message: { kind: 'continue', message, runId, n },
    groupId: conversationGroup(message),
    deduplicationId: `continue:${runId}:${n}`,
  })
}
