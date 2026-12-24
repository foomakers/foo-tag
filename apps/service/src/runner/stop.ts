import { Table, createDocClient, configFromEnv } from '@learnn/storage-dynamodb'
import { jobKey } from '@learnn/session'

/** A thread whose run must stop. */
export interface StopTarget {
  teamId?: string
  channelId: string
  threadTs: string
}

/** Cross-process stop: the worker records, the runner polls (ADR-010: state, no extra queue). */
export interface StopStore {
  request(target: StopTarget): Promise<void>
  pending(): Promise<StopTarget[]>
  clear(target: StopTarget): Promise<void>
}

/** Runner poll interval; stop latency is this plus the container stop, within 15 s. */
export const STOP_POLL_MS = 5_000

const PK = 'RUNNER_STOPS'
const key = (target: StopTarget): string =>
  target.teamId === undefined ? JSON.stringify([target.channelId, target.threadTs]) : jobKey(target)

export class InMemoryStopStore implements StopStore {
  private readonly targets = new Map<string, StopTarget>()
  async request(target: StopTarget): Promise<void> {
    this.targets.set(key(target), target)
  }
  async pending(): Promise<StopTarget[]> {
    return [...this.targets.values()]
  }
  async clear(target: StopTarget): Promise<void> {
    this.targets.delete(key(target))
  }
}

export function dynamoStopStore(table: Table): StopStore {
  return {
    request: async target => {
      await table.put({ pk: PK, sk: key(target), ...target })
    },
    pending: async () =>
      (await table.query(PK)).map(item => ({
        ...(typeof item['teamId'] === 'string' && { teamId: item['teamId'] }),
        channelId: String(item['channelId']),
        threadTs: String(item['threadTs']),
      })),
    clear: async target => {
      await table.delete(PK, key(target))
    },
  }
}

export function dynamoStopStoreFromEnv(env: Record<string, string | undefined>): StopStore {
  const config = configFromEnv(env)
  return dynamoStopStore(new Table(createDocClient(config), config.table))
}

/**
 * One poll: stops each recorded thread's run, then clears the record. Idempotent: stopping a
 * thread with no run is a no-op, and a failed stop keeps the record for the next poll.
 */
export async function pollStops(
  store: StopStore,
  stop: (target: StopTarget) => Promise<void>,
): Promise<void> {
  for (const target of await store.pending()) {
    await stop(target)
    await store.clear(target)
  }
}
