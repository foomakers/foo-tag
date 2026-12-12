import type { SlackMessageChange, SlackMessageEvent } from './events.js'
import type { ChangeEventStore, RawEventStore } from './event-log.js'
import { isActionableMention } from './mention.js'

export type AckFn = () => Promise<void>

export interface ReceiveDeps {
  rawEvents: RawEventStore
  botUserId: string
  /** Downstream pipeline for actionable mentions and active thread replies. */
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
  if (!isNew) return
  if (source === 'app_mention' && !isActionableMention(event, deps.botUserId)) return
  await deps.process(event)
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
