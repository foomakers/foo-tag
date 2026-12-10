import type { SlackMessageChange, SlackMessageEvent } from './events.js'
import type { RawEventStore } from './event-log.js'
import { isActionableMention } from './mention.js'

export type AckFn = () => Promise<void>

export interface ReceiveDeps {
  rawEvents: RawEventStore
  botUserId: string
  /** Downstream pipeline, invoked only for a first-delivery actionable mention. */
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
  if (!isNew) return
  if (!isActionableMention(event, deps.botUserId)) return
  await deps.process(event)
}

export interface ReceiveChangeDeps {
  rawEvents: RawEventStore
  /** Edit/delete handling, invoked only for a first delivery. */
  process: (change: SlackMessageChange) => Promise<void>
}

/** Same persist-before-ack + retry-collapse invariant as {@link receiveEvent}, for edits and deletions. */
export async function receiveChange(
  deps: ReceiveChangeDeps,
  change: SlackMessageChange,
  ack: AckFn,
): Promise<void> {
  const { isNew } = deps.rawEvents.persist(change)
  await ack()
  if (!isNew) return
  await deps.process(change)
}
