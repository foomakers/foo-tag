import type { SlackMessageEvent } from './events.js'
import type { RawEventStore } from './event-log.js'
import { isActionableMention } from './mention.js'
import { UnsentRefusal } from './publish.js'

export type AckFn = () => Promise<void>

export interface ReceiveDeps {
  rawEvents: RawEventStore
  botUserId: string
  /** First actionable mention, or a refusal-only retry on the original thread. */
  process: (event: SlackMessageEvent) => Promise<void>
}

/**
 * Transport entry point. Persists the raw event BEFORE acking (so nothing is lost
 * on a Socket Mode reconnect), acks within the protocol limit, collapses retries
 * via the idempotency key, and only then forwards an actionable mention downstream.
 */
export async function receiveEvent(
  deps: ReceiveDeps,
  event: SlackMessageEvent,
  ack: AckFn,
): Promise<void> {
  const { isNew } = deps.rawEvents.persist(event)
  await ack()
  if (!isActionableMention(event, deps.botUserId)) return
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
