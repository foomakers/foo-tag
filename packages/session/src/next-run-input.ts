import { isModelInput, type ActiveRuns, type PendingInputs } from '@learnn/collaboration'
import { InputDeliveryUnknownError } from '@learnn/execution'
import { replyThreadTs, stripMention, type SlackMessageEvent } from '@learnn/slack'
import type { RunContext } from './sandbox-run.js'
import type { JobState } from './stop-resume.js'

/** One in-flight request per conversation, including its queued follow-ups. */
export class ThreadRuns implements ActiveRuns {
  private readonly active = new Map<string, string>()

  constructor(readonly pending: PendingInputs) {}

  activeJobId(channelId: string, threadTs: string, teamId?: string): string | undefined {
    return this.active.get(JSON.stringify([teamId, channelId, threadTs]))
  }

  run(
    event: SlackMessageEvent & { inputId: number; botUserId?: string },
    deliver: (e: SlackMessageEvent) => Promise<void>,
  ): Promise<void> {
    const jobId = JSON.stringify([event.teamId, event.channelId, event.eventId])
    // Older queued replies precede the mention that restarted the conversation.
    this.pending.append(jobId, event.text, { inputId: event.inputId }, event.botUserId)
    return this.drain(event, jobId, deliver)
  }

  async drain(
    event: SlackMessageEvent,
    jobId: string,
    deliver: (e: SlackMessageEvent) => Promise<void>,
  ): Promise<void> {
    const { teamId, channelId } = event
    const threadTs = replyThreadTs(event)
    const conversation = { teamId, channelId, threadTs }
    const key = JSON.stringify([teamId, channelId, threadTs])
    this.active.set(key, jobId)
    const failures: unknown[] = []
    try {
      for (;;) {
        const input = this.pending.takeNext(conversation)
        if (!input) break
        try {
          await deliver({
            ...conversation,
            eventId: input.eventId,
            userId: input.authorId ?? '',
            ts: input.messageTs ?? '',
            text: input.text,
            ...(input.attachmentNoticePending && { hasAttachments: true }),
          })
        } catch (error) {
          failures.push(error)
          // Keep FIFO on startup failure. After dispatch, a failed post cannot block replies.
          if (this.pending.release(input)) break
        }
      }
    } finally {
      this.active.delete(key)
    }
    throwDeliveryFailures(failures)
  }
}

function throwDeliveryFailures(failures: unknown[]): void {
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'Thread deliveries failed')
}

/** A Slack thread outlives every provider session opened for it. */
export const queueKey = (channelId: string, threadTs: string) => `${channelId}:${threadTs}`

export const previousQueueId = (job: JobState | null | undefined) =>
  job?.legacyQueueId ?? job?.jobId

interface RunInput {
  id?: number
  text: string
  /** The provider may already hold it: never send it again. */
  inDoubt?(): boolean
  begin?(): void
  release?(): void
  accept?(): void
  acknowledge?(): void
}

function pendingForRun({ jobs, pending, threadTs }: RunContext, channelId: string): RunInput[] {
  if (!pending) return []
  const key = queueKey(channelId, threadTs)
  const job = jobs?.get(threadTs)
  if (!job?.legacyQueueId) return pending.forDelivery(key)
  const { legacyQueueId, ...migrated } = job
  const rows = pending.forDelivery(key, legacyQueueId)
  jobs?.set(threadTs, migrated)
  return rows
}

export function inputsForRun(ctx: RunContext, channelId: string, initial?: string): RunInput[] {
  const { jobs, threadTs } = ctx
  const rows = pendingForRun(ctx, channelId)
  for (const text of jobs?.get(threadTs)?.queuedInputs ?? []) {
    rows.push({
      text,
      acknowledge() {
        const current = jobs?.get(threadTs)
        if (current?.queuedInputs[0] === text) {
          jobs?.set(threadTs, { ...current, queuedInputs: current.queuedInputs.slice(1) })
        }
      },
    })
  }
  return initial ? [...rows, { text: initial }] : rows
}

// Durable rows have stable IDs. Only the head of a thread's in-memory FIFO can be sent.
const sending = new WeakMap<object, Map<number | string, Promise<boolean>>>()

function skipInDoubt(input: RunInput): boolean {
  input.acknowledge?.()
  return true
}
/** Persist the attempt first. Only a confirmed rejection releases the row for a retry. */
async function attempt(input: RunInput, send: () => Promise<boolean>): Promise<boolean> {
  // A failed bookkeeping write must not hide the provider's answer: an unreleased claim only
  // makes the row in-doubt, and an unrecorded acceptance is covered by the acknowledgement retry.
  const quiet = (write?: () => void) => {
    try {
      write?.()
    } catch {
      // Retried through the acknowledgement or resolved as in-doubt.
    }
  }
  try {
    input.begin?.()
    const sent = await send()
    quiet(sent ? input.accept?.bind(input) : input.release?.bind(input))
    return sent
  } catch (error) {
    if (!(error instanceof InputDeliveryUnknownError)) quiet(input.release?.bind(input))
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
  if (input.inDoubt?.()) return skipInDoubt(input)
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
  const key = input.id ?? ctx.threadTs
  const rows = sending.get(store) ?? new Map<number | string, Promise<boolean>>()
  sending.set(store, rows)
  const previous = rows.get(key)
  if (previous) {
    if (!(await previous)) return deliverInput(ctx, input, send)
    if (rows.get(key) !== previous) return true
  } else if (!(await firstAttempt(rows, key, input, send))) return false
  // A failed delete leaves the accepted send reserved. Retry only the acknowledgement.
  input.acknowledge()
  rows.delete(key)
  return true
}

/**
 * Inputs for a job's next run: the pending queue (taken and cleared atomically
 * through Collaboration's contract) followed by inputs that arrived idle after
 * the previous run ended — overall FIFO. Empty ⇒ the run proceeds with none.
 */
export function composeNextRunInput(
  deps: { pending: Pick<PendingInputs, 'takePending'>; botUserId?: string },
  jobId: string,
  idleInputs: readonly string[] = [],
): string[] {
  // Registered edits retain the original Slack markup, including after a restart.
  const queued = deps.pending.takePending(jobId, (text, storedBotUserId) => {
    const botUserId = deps.botUserId ?? storedBotUserId
    if (!botUserId) {
      // Only legacy rows without a known bot need the conservative command check.
      const candidate = text.replace(/<@[^>\s]+>/g, '')
      return isModelInput(text) && isModelInput(candidate) ? text : undefined
    }
    const prompt = stripMention(text, botUserId)
    return isModelInput(prompt) ? prompt : undefined
  })
  return [...queued, ...idleInputs]
}
