import type { SlackMessageChange, SlackMessageEvent } from './events.js'
import type { ChangeEventStore, RawEventStore } from './event-log.js'
import { isActionableMention } from './mention.js'
import { UnsentRefusal } from './publish.js'

export type AckFn = () => Promise<void>

export interface ReceiveDeps {
  rawEvents: RawEventStore
  botUserId: string
  /** Actionable mention, active thread reply, or a refusal-only retry on the original thread. */
  process: (event: SlackMessageEvent) => Promise<void>
}

/**
 * Transport entry point. Persists the raw event BEFORE acking (so nothing is lost
 * on a Socket Mode reconnect), acks within the protocol limit, collapses retries
 * via the idempotency key, and only then forwards the input downstream.
 * The transport filters thread replies before persistence to exclude unrelated chat.
 */
export async function receiveEvent(
  deps: ReceiveDeps,
  event: SlackMessageEvent,
  ack: AckFn,
  source: 'app_mention' | 'thread_reply' = 'app_mention',
): Promise<void> {
  const { isNew } = deps.rawEvents.persist(event)
  await ack()
  if (source === 'app_mention' && !isActionableMention(event, deps.botUserId)) return
  return deliverWithRefusalRetry(deps, event, isNew)
}

async function deliverWithRefusalRetry(
  deps: ReceiveDeps,
  event: SlackMessageEvent,
  isNew: boolean,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    // The timer and Slack redelivery compete for the same atomic claim.
    if (!isNew || attempt > 0) {
      const threadTs = deps.rawEvents.claimRefusal(event)
      if (threadTs === undefined) return
      event = { ...event, threadTs, retryRefusal: true }
    }
    try {
      return await deps.process(event)
    } catch (error) {
      if (!(error instanceof UnsentRefusal)) throw error
      deps.rawEvents.deferRefusal(event)
      const { retryAt } = error
      if (attempt > 0 || retryAt === undefined) throw error.cause
      await new Promise(resolve => setTimeout(resolve, retryAt - Date.now()))
    }
  }
}

export interface ReceiveChangeDeps {
  rawEvents: ChangeEventStore
  /** Failed changes remain pending until the next delivery. */
  process: (change: SlackMessageChange) => Promise<void>
}

/** Same persist-before-ack + retry-collapse invariant as {@link receiveEvent}, for edits and deletions. */
export async function receiveChange(
  deps: ReceiveChangeDeps,
  change: SlackMessageChange,
  ack: AckFn,
  payload?: object,
): Promise<void> {
  deps.rawEvents.persist(change, payload)
  await ack()
  await deps.rawEvents.processPendingChange(change, deps.process)
}
