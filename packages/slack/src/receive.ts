import {
  UnsentRefusal,
  retryRepositoryNotices,
  replyThreadTs,
  type AckFn,
  type ChannelChange,
  type ChannelMessage,
  type RawEventStore,
} from '@learnn/shared'
import {
  toChannelChange,
  toChannelMessage,
  type SlackMessageChange,
  type SlackMessageEvent,
} from './events.js'
import { processPendingChange } from './event-log.js'
import { isActionableMention } from './mention.js'
export interface ReceiveDeps {
  rawEvents: RawEventStore
  botUserId: string
  /** Actionable mention, active thread reply, or a refusal-only retry on the original thread. */
  process: (message: ChannelMessage) => Promise<void>
  /** Recover a persisted repository refusal on raw redelivery without routing a new input. */
  processDuplicate?: ((message: ChannelMessage) => Promise<void>) | undefined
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
  const { isNew } = await deps.rawEvents.persist(event, event, false)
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
    let process = deps.process
    // The timer and Slack redelivery compete for the same atomic claim.
    if (!isNew || attempt > 0) {
      const threadTs = await deps.rawEvents.claimRefusal(event)
      if (threadTs === undefined) {
        if (!deps.processDuplicate) return
        process = deps.processDuplicate
      } else {
        event = { ...event, threadTs, retryRefusal: true }
      }
    }
    try {
      return await process(toChannelMessage(event, deps.botUserId))
    } catch (error) {
      if (!(error instanceof UnsentRefusal)) return retryRepositoryNotices(error)
      await deps.rawEvents.deferRefusal(event, replyThreadTs(event))
      const { retryAt } = error
      if (attempt > 0 || retryAt === undefined) throw error.cause
      await new Promise(resolve => setTimeout(resolve, retryAt - Date.now()))
    }
  }
}

export interface ReceiveChangeDeps {
  rawEvents: RawEventStore
  botUserId: string
  /** Failed changes remain pending until the next delivery. */
  process: (change: ChannelChange) => Promise<void>
}

/** Same persist-before-ack + retry-collapse invariant as {@link receiveEvent}, for edits and deletions. */
export async function receiveChange(
  deps: ReceiveChangeDeps,
  change: SlackMessageChange,
  ack: AckFn,
  payload?: object,
): Promise<void> {
  await deps.rawEvents.persist(change, payload ?? change, true)
  await ack()
  await processPendingChange(deps.rawEvents, change, c =>
    deps.process(toChannelChange(c, deps.botUserId)),
  )
}
