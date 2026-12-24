import { isModelInput, type ActiveRuns, type PendingInputs } from '@learnn/collaboration'
import { InputDeliveryUnknownError } from '@learnn/execution'
import type { RunContext } from './sandbox-run.js'
import { jobKey, type JobConversation } from './job-key.js'
import type { JobState } from './stop-resume.js'
import {
  type ChannelMessage,
  type InputCandidate,
  type ThreadKey,
  replyThreadTs,
} from '@learnn/shared'

/** One in-flight request per conversation, including its queued follow-ups. */
export class ThreadRuns implements ActiveRuns {
  private readonly active = new Map<string, string>()

  constructor(readonly pending: PendingInputs) {}

  activeJobId(channelId: string, threadTs: string, teamId?: string): string | undefined {
    return this.active.get(JSON.stringify([teamId, channelId, threadTs]))
  }

  async run(
    event: ChannelMessage & { inputId: number; botUserId?: string },
    deliver: (e: ChannelMessage) => Promise<void>,
  ): Promise<void> {
    const jobId = JSON.stringify([event.teamId, event.channelId, event.eventId])
    const key = JSON.stringify([event.teamId, event.channelId, replyThreadTs(event)])
    // Claim the thread before the append yields, so a concurrent reply queues behind it.
    this.active.set(key, jobId)
    try {
      // Older queued replies precede the mention that restarted the conversation.
      await this.pending.append(jobId, event.text, { inputId: event.inputId }, event.botUserId)
    } catch (error) {
      this.active.delete(key)
      throw error
    }
    return this.drain(event, jobId, deliver)
  }

  private release(key: string, jobId: string): void {
    if (this.active.get(key) === jobId) this.active.delete(key)
  }

  async drain(
    event: ChannelMessage,
    jobId: string,
    deliver: (e: ChannelMessage) => Promise<void>,
  ): Promise<void> {
    const { teamId, channelId } = event
    const threadTs = replyThreadTs(event)
    const conversation = { teamId, channelId, threadTs }
    const key = JSON.stringify([teamId, channelId, threadTs])
    this.active.set(key, jobId)
    const failures: unknown[] = []
    try {
      for (;;) {
        let input = await this.pending.takeNext(conversation)
        if (!input) {
          // A reply may have queued behind us while that read was in flight: close, then re-check.
          this.release(key, jobId)
          input = await this.pending.takeNext(conversation)
          if (!input) break
          // Another run may have claimed the thread meanwhile: it drains this input.
          if (this.active.get(key) !== undefined) {
            await this.pending.release(input)
            break
          }
          this.active.set(key, jobId)
        }
        try {
          await deliver(queuedMessage(conversation, input))
        } catch (error) {
          failures.push(error)
          // Keep FIFO on startup failure. After dispatch, a failed post cannot block replies.
          if (await this.pending.release(input)) break
        }
      }
    } catch (error) {
      // Keep earlier delivery failures available to the transport if the queue fails.
      failures.push(error)
    } finally {
      this.release(key, jobId)
    }
    throwDeliveryFailures(failures)
  }
}

function queuedMessage(conversation: ThreadKey, input: InputCandidate): ChannelMessage {
  return {
    ...conversation,
    eventId: input.eventId,
    userId: input.authorId ?? '',
    ts: input.messageTs ?? '',
    text: input.text,
    ...(input.addressed !== undefined && { addressed: input.addressed }),
    ...(input.attachmentNoticePending && { hasAttachments: true }),
  }
}

function throwDeliveryFailures(failures: unknown[]): void {
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'Thread deliveries failed')
}

/** A conversation FIFO outlives every provider session opened for it. */
export const queueKey = (conversation: JobConversation) => `thread:${jobKey(conversation)}`

export function legacyThreadQueue({ teamId, channelId, threadTs }: JobConversation) {
  if (!teamId) return undefined
  return { jobId: `${channelId}:${threadTs}`, teamId, channelId, threadTs }
}

export const previousQueueId = (job: JobState | null | undefined) =>
  job?.legacyQueueId ?? job?.jobId

interface RunInput {
  id?: number
  text: string
  /** The provider may already hold it: never send it again. */
  inDoubt?(): Promise<boolean>
  begin?(): Promise<void>
  release?(): Promise<void>
  accept?(): Promise<void>
  acknowledge?(): void | Promise<void>
}

async function pendingForRun(ctx: RunContext, key: string): Promise<RunInput[]> {
  const { jobs, pending } = ctx
  if (!pending) return []
  const previous = jobs?.get(key)?.legacyQueueId
  const rows = await pending.forDelivery(queueKey(ctx), previous, legacyThreadQueue(ctx))
  const current = jobs?.get(key)
  if (current?.legacyQueueId && current.legacyQueueId === previous) {
    const migrated = { ...current }
    delete migrated.legacyQueueId
    jobs?.set(key, migrated)
  }
  return rows
}

export async function inputsForRun(ctx: RunContext, initial?: string): Promise<RunInput[]> {
  const { jobs } = ctx
  const key = jobKey(ctx)
  const rows = await pendingForRun(ctx, key)
  for (const text of jobs?.get(key)?.queuedInputs ?? []) {
    rows.push({
      text,
      acknowledge() {
        const current = jobs?.get(key)
        if (current?.queuedInputs[0] === text) {
          jobs?.set(key, { ...current, queuedInputs: current.queuedInputs.slice(1) })
        }
      },
    })
  }
  return initial ? [...rows, { text: initial }] : rows
}

// Durable rows have stable IDs. Only the head of a thread's in-memory FIFO can be sent.
const sending = new WeakMap<object, Map<number | string, Promise<boolean>>>()

async function skipInDoubt(input: RunInput): Promise<boolean> {
  await input.acknowledge?.()
  return true
}
/** Persist the attempt first. Only a confirmed rejection releases the row for a retry. */
async function attempt(input: RunInput, send: () => Promise<boolean>): Promise<boolean> {
  // A failed bookkeeping write must not hide the provider's answer: an unreleased claim only
  // makes the row in-doubt, and an unrecorded acceptance is covered by the acknowledgement retry.
  const quiet = async (write?: () => Promise<void>) => {
    try {
      await write?.()
    } catch {
      // Retried through the acknowledgement or resolved as in-doubt.
    }
  }
  try {
    await input.begin?.()
    const sent = await send()
    await quiet(sent ? input.accept?.bind(input) : input.release?.bind(input))
    return sent
  } catch (error) {
    if (!(error instanceof InputDeliveryUnknownError)) await quiet(input.release?.bind(input))
    return false
  }
}

/** First send of a row: at most once, so an unresolved earlier attempt is never repeated. */
async function firstAttempt(
  rows: Map<number | string, Promise<boolean>>,
  key: number | string,
  input: RunInput,
  send: () => Promise<boolean>,
): Promise<boolean> {
  if (await input.inDoubt?.()) return skipInDoubt(input)
  const delivery = attempt(input, send)
  rows.set(key, delivery)
  if (await delivery) return true
  rows.delete(key)
  return false
}

/** A replacement run waits for the previous send. A rejection releases the row for retry. */
export async function deliverInput(
  ctx: RunContext,
  input: RunInput,
  send: () => Promise<boolean>,
): Promise<boolean> {
  const store = input.id === undefined ? ctx.jobs : ctx.pending
  if (!store || !input.acknowledge) return send()
  const key = input.id ?? jobKey(ctx)
  const rows = sending.get(store) ?? new Map<number | string, Promise<boolean>>()
  sending.set(store, rows)
  const previous = rows.get(key)
  if (previous) {
    if (!(await previous)) return deliverInput(ctx, input, send)
    if (rows.get(key) !== previous) return true
  } else if (!(await firstAttempt(rows, key, input, send))) return false
  // A failed delete leaves the accepted send reserved. Retry only the acknowledgement.
  await input.acknowledge()
  rows.delete(key)
  return true
}

/**
 * Inputs for a job's next run: the pending queue (taken and cleared atomically
 * through Collaboration's contract) followed by inputs that arrived idle after
 * the previous run ended — overall FIFO. Empty ⇒ the run proceeds with none.
 */
export async function composeNextRunInput(
  deps: { pending: Pick<PendingInputs, 'takePending'>; botUserId?: string },
  jobId: string,
  idleInputs: readonly string[] = [],
): Promise<string[]> {
  const queued = await deps.pending.takePending(jobId, text =>
    isModelInput(text) ? text : undefined,
  )
  return [...queued, ...idleInputs]
}
