import type { RawEventStore } from '@learnn/shared'
import { type SlackMessageChange } from './events.js'

// Stores share one service connection. In-flight claims expire on process exit.
const inFlight = new WeakMap<RawEventStore, Map<string, Promise<void>>>()

/** Process a recorded change once: duplicates wait their turn and rerun only after a failure. */
export async function processPendingChange(
  store: RawEventStore,
  change: SlackMessageChange,
  process: (change: SlackMessageChange) => Promise<void>,
): Promise<void> {
  if (!(await store.isChangePending(change))) return
  const id = JSON.stringify([change.teamId, change.channelId, change.eventId])
  const active = inFlight.get(store) ?? new Map<string, Promise<void>>()
  inFlight.set(store, active)
  const run = async () => {
    await process(change)
    await store.clearChangePending(change)
  }
  // Each duplicate waits its turn and runs only if the previous attempt failed.
  const previous = active.get(id)
  const attempt = previous ? previous.catch(run) : Promise.resolve().then(run)
  active.set(id, attempt)
  try {
    await attempt
  } finally {
    if (active.get(id) === attempt) active.delete(id)
  }
}
