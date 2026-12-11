import type { SlackMessageEvent } from './events.js'
import type { RawEventStore } from './event-log.js'
import { isActionableMention } from './mention.js'

export type AckFn = () => Promise<void>

/** A pipeline with its own input store signals when it has accepted a fresh mention. */
export type MentionHandler =
  | { acknowledgeOn?: 'receipt'; process: (event: SlackMessageEvent) => Promise<void> }
  | {
      acknowledgeOn: 'registration'
      process: (event: SlackMessageEvent, onRegistered: () => Promise<void>) => Promise<void>
    }
  | {
      handleMention: (event: SlackMessageEvent, onRegistered: () => Promise<void>) => Promise<void>
    }

export type ReceiveDeps = MentionHandler & {
  rawEvents: RawEventStore
  botUserId: string
  /** Acknowledgement reaction on a registered mention; a failure is non-fatal. */
  react?: (event: SlackMessageEvent) => Promise<void>
  onReactError?: (error: unknown) => void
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
  const acknowledge = async (): Promise<void> => {
    try {
      await deps.react?.(event)
    } catch (error) {
      deps.onReactError?.(error)
    }
  }
  if ('handleMention' in deps) {
    return deps.handleMention(event, () => waitForReaction(acknowledge()))
  }
  if (deps.acknowledgeOn === 'registration') {
    return deps.process(event, () => waitForReaction(acknowledge()))
  }
  void acknowledge()
  await deps.process(event)
}

/** Give the reaction its visibility budget without letting a stalled Slack call hold later feedback. */
async function waitForReaction(reaction: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      reaction,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, 3000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
