import { Table, createDocClient, configFromEnv } from '@learnn/storage-dynamodb'
import { jobKey } from '@learnn/session'

/** A thread whose run must stop. */
export interface StopTarget {
  teamId: string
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

// Old runners query all of RUNNER_STOPS and acknowledge by a two-part key.
// Keep scoped stops in their own partition. See the runbook for cutover and rollback.
const PK = 'RUNNER_STOPS_V2'

export class InMemoryStopStore implements StopStore {
  private readonly targets = new Map<string, StopTarget>()
  async request(target: StopTarget): Promise<void> {
    this.targets.set(jobKey(target), target)
  }
  async pending(): Promise<StopTarget[]> {
    return [...this.targets.values()]
  }
  async clear(target: StopTarget): Promise<void> {
    this.targets.delete(jobKey(target))
  }
}

export function dynamoStopStore(table: Table): StopStore {
  return {
    request: async target => {
      if (!target.teamId) throw new Error('Runner stop requires a workspace id')
      await table.put({ pk: PK, sk: jobKey(target), ...target })
    },
    pending: async () =>
      (await table.query(PK)).flatMap(({ sk, teamId, channelId, threadTs }) => {
        if (
          typeof teamId !== 'string' ||
          !teamId ||
          typeof channelId !== 'string' ||
          typeof threadTs !== 'string'
        )
          return []
        const target = { teamId, channelId, threadTs }
        return sk === jobKey(target) ? [target] : []
      }),
    clear: async target => {
      await table.delete(PK, jobKey(target))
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
