import {
  connectorCallRecordSchema,
  isTrackerId,
  parseTrackerId,
  type ChannelTrackerStore,
  type ConnectorAuditLog,
  type ConnectorCallRecord,
  type ConnectorReads,
  type ConnectorState,
  type ConnectorStateStore,
  type ConnectorSummary,
  type ConnectorsStore,
  type QueueItem,
  type QueueStatus,
  type TrackerId,
  type UnavailableReason,
  type WorkQueue,
} from '@learnn/shared'
import type { Item, Table, TxOp } from './client.js'
import { Appender } from './execution.js'
import { P, pad, unpad } from './keys.js'

const S = { '#s': 'status' }

function toState(i: Item): ConnectorState {
  const reason = i['reason'] as UnavailableReason | undefined
  return {
    connector: i.sk,
    status: i['status'] as ConnectorState['status'],
    ...(reason ? { reason } : {}),
    updatedAt: i['updatedAt'] as string,
  }
}

const stateItem = (connector: string, status: string, reason?: UnavailableReason): Item => ({
  pk: P.connState,
  sk: connector,
  status,
  ...(reason ? { reason } : {}),
  updatedAt: new Date().toISOString(),
})

/** The write behind `markAvailable`, for a caller that includes it in its transaction. */
export const availableOp = (connector: string): TxOp => ({
  put: stateItem(connector, 'available'),
})

class DynamoConnectorState implements ConnectorStateStore {
  constructor(private readonly t: Table) {}

  private write(connector: string, status: string, reason?: UnavailableReason): Promise<boolean> {
    return this.t.put(stateItem(connector, status, reason))
  }

  async markUnavailable(connector: string, reason: UnavailableReason): Promise<void> {
    await this.write(connector, 'unavailable', reason)
  }

  async markAvailable(connector: string): Promise<void> {
    await this.write(connector, 'available')
  }

  async get(connector: string): Promise<ConnectorState> {
    const item = await this.t.get(P.connState, connector)
    return item ? toState(item) : { connector, status: 'available', updatedAt: '' }
  }

  async isBlocked(connector: string): Promise<boolean> {
    return (await this.get(connector)).status === 'unavailable'
  }

  async list(): Promise<ConnectorState[]> {
    return (await this.t.query(P.connState)).map(toState)
  }
}

const toQueueItem = (i: Item): QueueItem => ({
  id: unpad(i.sk),
  connector: i['connector'] as string,
  payload: i['payload'] as string,
  status: i['status'] as QueueStatus,
})

const MAX_SETTLE_ATTEMPTS = 5

/**
 * One item per entry (`sk` = padded sequence). One drainer per connector: `claim` puts a
 * `CONN_RUNNING` marker and flips the head in one transaction; leaving `running` removes it.
 */
class DynamoWorkQueue implements WorkQueue {
  constructor(private readonly t: Table) {}

  private async items(connector: string): Promise<Item[]> {
    return (await this.t.query(P.connQueue)).filter(i => i['connector'] === connector)
  }

  /** Conditional status move; true when applied. Running items also free the connector marker. */
  private async settle(
    id: number,
    to: QueueStatus,
    from: readonly QueueStatus[],
  ): Promise<boolean> {
    for (let attempt = 0; attempt < MAX_SETTLE_ATTEMPTS; attempt++) {
      const item = await this.t.get(P.connQueue, pad(id))
      if (!item || !from.includes(item['status'] as QueueStatus)) return false
      const move = {
        update: { pk: P.connQueue, sk: pad(id) },
        expr: 'SET #s = :to',
        cond: '#s = :cur',
        names: S,
        values: { ':to': to, ':cur': item['status'] },
      }
      const running = item['status'] === 'running'
      const marker = { del: { pk: P.connRunning, sk: item['connector'] as string } }
      if (await this.t.transact(running ? [move, marker] : [move])) return true
    }
    return false
  }

  async recoverRunning(): Promise<number> {
    const running = (await this.t.query(P.connQueue)).filter(i => i['status'] === 'running')
    const moved = await Promise.all(
      running.map(i => this.settle(unpad(i.sk), 'queued', ['running'])),
    )
    return moved.filter(Boolean).length
  }

  async enqueue(connector: string, payload: string): Promise<number> {
    const id = await this.t.nextSeq('connQueue')
    await this.t.put({ pk: P.connQueue, sk: pad(id), connector, payload, status: 'queued' })
    return id
  }

  async peek(connector: string): Promise<QueueItem | undefined> {
    const head = (await this.items(connector)).find(i => i['status'] === 'queued')
    return head && toQueueItem(head)
  }

  async claim(connector: string): Promise<QueueItem | undefined> {
    const rows = await this.items(connector)
    const head = rows.find(i => i['status'] === 'queued')
    if (!head || rows.some(i => i['status'] === 'running')) return undefined
    const won = await this.t.transact([
      {
        put: { pk: P.connRunning, sk: connector, itemId: unpad(head.sk) },
        cond: 'attribute_not_exists(pk)',
      },
      {
        update: { pk: head.pk, sk: head.sk },
        expr: 'SET #s = :r',
        cond: '#s = :q',
        names: S,
        values: { ':r': 'running', ':q': 'queued' },
      },
    ])
    return won ? { ...toQueueItem(head), status: 'running' } : undefined
  }

  async release(id: number): Promise<void> {
    await this.settle(id, 'queued', ['running'])
  }

  async markDone(id: number): Promise<void> {
    await this.settle(id, 'done', ['queued', 'running'])
  }

  async markBlocked(id: number): Promise<void> {
    await this.settle(id, 'blocked', ['queued', 'running'])
  }

  private async count(connector: string, status: QueueStatus): Promise<number> {
    return (await this.items(connector)).filter(i => i['status'] === status).length
  }

  depth(connector: string): Promise<number> {
    return this.count(connector, 'queued')
  }

  blocked(connector: string): Promise<number> {
    return this.count(connector, 'blocked')
  }
}

class DynamoChannelTrackers implements ChannelTrackerStore {
  constructor(private readonly t: Table) {}

  async get(teamId: string, channelId: string, repo: string): Promise<TrackerId | undefined> {
    const item = await this.t.get(P.channelTrackers, `${teamId}#${channelId}#${repo}`)
    const raw = item?.['tracker']
    const id = typeof raw === 'string' ? parseTrackerId(raw) : undefined
    return id && isTrackerId(id) ? id : undefined
  }

  async set(teamId: string, channelId: string, repo: string, tracker: TrackerId): Promise<void> {
    await this.t.put({ pk: P.channelTrackers, sk: `${teamId}#${channelId}#${repo}`, tracker })
  }
}

class DynamoConnectorAudit implements ConnectorAuditLog {
  private readonly log: Appender
  constructor(private readonly t: Table) {
    this.log = new Appender(t, P.connAudit, 'connAudit')
  }

  async append(record: ConnectorCallRecord): Promise<void> {
    await this.log.append({ doc: connectorCallRecordSchema.parse(record) })
  }

  async list(): Promise<ConnectorCallRecord[]> {
    return (await this.t.query(P.connAudit)).map(i => connectorCallRecordSchema.parse(i['doc']))
  }
}

function summaries(states: Item[], queue: Item[]): ConnectorSummary[] {
  const names = new Set([...states.map(s => s.sk), ...queue.map(q => q['connector'] as string)])
  const count = (c: string, status: string): number =>
    queue.filter(q => q['connector'] === c && q['status'] === status).length
  return [...names].sort().map(connector => {
    const state = states.find(s => s.sk === connector)
    const reason = state?.['reason'] as UnavailableReason | undefined
    return {
      connector,
      status: (state?.['status'] as ConnectorSummary['status'] | undefined) ?? 'available',
      ...(reason ? { reason } : {}),
      queued: count(connector, 'queued'),
      blocked: count(connector, 'blocked'),
    }
  })
}

const connectorReads = (t: Table): ConnectorReads => ({
  states: async () => ({
    available: true,
    value: summaries(await t.query(P.connState), await t.query(P.connQueue)),
  }),
})

export const connectorsStore = (t: Table): ConnectorsStore => ({
  state: new DynamoConnectorState(t),
  queue: new DynamoWorkQueue(t),
  channelTrackers: new DynamoChannelTrackers(t),
  reads: connectorReads(t),
  audit: new DynamoConnectorAudit(t),
})
