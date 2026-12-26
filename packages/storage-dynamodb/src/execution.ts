import type {
  ActiveRun,
  EgressDenial,
  EgressDenials,
  ExecutionStore,
  ModelProxyAudit,
  PatchRecord,
  PatchRepository,
  ProxyAuditRecord,
  ProxyAuditSink,
  ProxyCallMetadata,
  Readable,
  RunCheckpoint,
  RunCheckpointRepository,
  ThreadSandbox,
  ThreadSandboxRepository,
} from '@learnn/shared'
import type { Item, Table } from './client.js'
import { P, pad } from './keys.js'

/** Appends are chained per process so concurrent calls keep call order; `seq` orders across processes. */
export class Appender {
  private tail: Promise<unknown> = Promise.resolve()
  constructor(
    private readonly t: Table,
    private readonly pk: string,
    private readonly counter: string,
  ) {}

  append(row: Record<string, unknown>): Promise<void> {
    const run = async (): Promise<void> => {
      const seq = await this.t.nextSeq(this.counter)
      await this.t.put({ pk: this.pk, sk: pad(seq), ...row })
    }
    const done = this.tail.then(run, run)
    this.tail = done.catch(() => undefined)
    return done
  }
}

class DynamoAuditSink implements ProxyAuditSink {
  private readonly log: Appender
  constructor(t: Table) {
    this.log = new Appender(t, P.proxyAudit, 'proxyAudit')
  }
  record(e: ProxyAuditRecord): Promise<void> {
    return this.log.append({
      method: e.method,
      path: e.path,
      outcome: e.outcome,
      ...(e.bytes === undefined ? {} : { bytes: e.bytes }),
    })
  }
}

class DynamoModelAudit implements ModelProxyAudit {
  private readonly log: Appender
  constructor(private readonly t: Table) {
    this.log = new Appender(t, P.modelAudit, 'modelAudit')
  }
  append(r: ProxyCallMetadata): Promise<void> {
    return this.log.append({
      job: r.job,
      run: r.run,
      generation: r.generation,
      method: r.method,
      path: r.path,
      outcome: r.outcome,
      bytes: r.bytes,
      timestamp: r.timestamp,
    })
  }
  async rows(): Promise<ProxyCallMetadata[]> {
    return (await this.t.query(P.modelAudit)).map(
      ({ pk: _pk, sk: _sk, ...row }) => row as unknown as ProxyCallMetadata,
    )
  }
}

class DynamoEgressDenials implements EgressDenials {
  private readonly log: Appender
  constructor(private readonly t: Table) {
    this.log = new Appender(t, P.egressDenials, 'egressDenials')
  }
  append(r: EgressDenial): Promise<void> {
    return this.log.append({
      run: r.run,
      host: r.host,
      port: r.port,
      reason: r.reason,
      timestamp: r.timestamp,
    })
  }
  async rows(): Promise<EgressDenial[]> {
    return (await this.t.query(P.egressDenials)).map(
      ({ pk: _pk, sk: _sk, ...row }) => row as unknown as EgressDenial,
    )
  }
}

class DynamoRunCheckpoints implements RunCheckpointRepository {
  constructor(private readonly t: Table) {}

  async get(conversation: string, runId: string): Promise<RunCheckpoint | undefined> {
    const item = await this.t.get(P.runCheckpoints, `${conversation}#${runId}`)
    return item && (JSON.parse(item['body'] as string) as RunCheckpoint)
  }

  async put(c: RunCheckpoint): Promise<void> {
    await this.t.put({
      pk: P.runCheckpoints,
      sk: `${c.conversation}#${c.runId}`,
      conversation: c.conversation,
      startedAt: c.startedAt,
      body: JSON.stringify(c),
    })
  }

  async forConversation(conversation: string): Promise<RunCheckpoint[]> {
    const items = await this.t.query(P.runCheckpoints, `${conversation}#`)
    return items.map(i => JSON.parse(i['body'] as string) as RunCheckpoint)
  }

  async active(): Promise<Readable<ActiveRun[]>> {
    const items = await this.t.query(P.runCheckpoints, '', ['conversation', 'startedAt'])
    return {
      available: true,
      value: items
        // Checkpoints written before these attributes existed carry them only in `body`.
        .filter(i => i['conversation'] !== undefined)
        .map(i => ({
          conversation: i['conversation'] as string,
          startedAt: i['startedAt'] as number,
        })),
    }
  }

  async delete(conversation: string, runId: string): Promise<void> {
    await this.t.delete(P.runCheckpoints, `${conversation}#${runId}`)
  }
}

const threadSandboxes = (t: Table): ThreadSandboxRepository => {
  const parse = (item: Record<string, unknown>) =>
    JSON.parse(item['body'] as string) as ThreadSandbox
  return {
    get: async conversation => {
      const item = await t.get(P.threadSandboxes, conversation)
      return item && parse(item)
    },
    put: async sandbox => {
      const { conversation: sk } = sandbox
      await t.put({ pk: P.threadSandboxes, sk, body: JSON.stringify(sandbox) })
    },
    stopIfIdle: async observed => {
      if (observed.state !== 'idle') return false
      const body = JSON.stringify({ ...observed, state: 'stopped' })
      return t.put(
        { pk: P.threadSandboxes, sk: observed.conversation, body },
        '#body = :observed',
        { '#body': 'body' },
        { ':observed': JSON.stringify(observed) },
      )
    },
    replaceIfCurrent: async (observed, next) => {
      if (next.conversation !== observed.conversation) return false
      return t.put(
        { pk: P.threadSandboxes, sk: observed.conversation, body: JSON.stringify(next) },
        '#body = :observed',
        { '#body': 'body' },
        { ':observed': JSON.stringify(observed) },
      )
    },
    list: async () => (await t.query(P.threadSandboxes)).map(parse),
  }
}

const patches = (t: Table): PatchRepository => ({
  create: async patch => {
    const sk = JSON.stringify([patch.teamId, patch.channelId, patch.name])
    const applied = await t.put({ pk: P.patches, sk, patch }, 'attribute_not_exists(pk)')
    return applied ? { applied: true, value: undefined } : { applied: false, reason: 'name-taken' }
  },
  get: async (teamId, channelId, name) => {
    const sk = JSON.stringify([teamId, channelId, name])
    const item = await t.get<Item & { patch: PatchRecord }>(P.patches, sk)
    return item?.patch
  },
})

export const executionStore = (t: Table): ExecutionStore => ({
  proxyAudit: new DynamoAuditSink(t),
  modelAudit: new DynamoModelAudit(t),
  egressDenials: new DynamoEgressDenials(t),
  runCheckpoints: new DynamoRunCheckpoints(t),
  threadSandboxes: threadSandboxes(t),
  patches: patches(t),
})
