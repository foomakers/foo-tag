import {
  StorageError,
  UNAVAILABLE,
  type AuditEntry,
  type AuditRecord,
  type CallPlan,
  type IntegrityStore,
  type KeyOperation,
  type Operation,
  type OperationFailure,
  type OperationRow,
  type OperationStatus,
  type RecordedOperation,
  type TransitionExtras,
} from '@learnn/shared'
import type { Item, Table, TxOp } from './client.js'
import { P, pad } from './keys.js'

const now = (): string => new Date().toISOString()

const toOperation = (i: Item): Operation => ({
  id: i['id'] as number,
  runId: i['runId'] as string,
  type: i['type'] as string,
  state: i['status'] as OperationStatus,
  idempotencyKey: (i['idempotencyKey'] as string | null) ?? null,
  input: JSON.parse((i['input'] as string | undefined) ?? '{}') as Record<string, unknown>,
  externalRef: (i['externalRef'] as string | null) ?? null,
  detail: (i['detail'] as string | null) ?? null,
  plannedAt: i['plannedAt'] as string,
})

function operationItem(id: number, row: OperationRow): Item {
  if (typeof row.runId !== 'string' || typeof row.type !== 'string')
    throw new StorageError('operation requires string runId and type')
  return {
    pk: P.ops,
    sk: pad(id),
    id,
    runId: row.runId,
    type: row.type,
    status: row.status,
    detail: row.detail ?? null,
    plannedAt: now(),
  }
}

/** All operations in id order (one consistent partition query). */
const allOperations = async (t: Table): Promise<Operation[]> =>
  (await t.query(P.ops)).map(toOperation)

async function auditItem(t: Table, a: AuditRecord): Promise<Item> {
  const n = await t.nextSeq('audit')
  return {
    pk: P.audit(a.operationId),
    sk: pad(n),
    operationId: a.operationId,
    actor: a.actor,
    action: a.action,
    detail: a.detail ?? null,
    createdAt: now(),
  }
}

async function transition(
  t: Table,
  id: number,
  { from, to }: { from: string; to: string },
  extras: TransitionExtras = {},
): Promise<boolean> {
  const sets = ['#st = :to']
  const values: Record<string, unknown> = { ':to': to, ':from': from }
  if (extras.detail !== undefined) {
    sets.push('detail = :d')
    values[':d'] = extras.detail
  }
  if (extras.externalRef !== undefined) {
    sets.push('externalRef = :x')
    values[':x'] = extras.externalRef
  }
  const update = {
    expr: `SET ${sets.join(', ')}`,
    cond: '#st = :from',
    names: { '#st': 'status' },
    values,
  }
  const done = extras.audit
    ? await t.transact([
        { update: { pk: P.ops, sk: pad(id) }, ...update },
        { put: await auditItem(t, { ...extras.audit, operationId: id }) },
      ])
    : await t.update(P.ops, pad(id), update)
  if (done) return true
  if (!(await t.get(P.ops, pad(id)))) throw new Error(`operation ${id} not found`)
  return false
}

const ledger = (t: Table) => {
  const record = async (row: OperationRow): Promise<number> => {
    const id = await t.nextSeq('operations')
    await t.put(operationItem(id, row))
    return id
  }
  return {
    recordOperation: record,
    planCall: (c: Parameters<IntegrityStore['planCall']>[0]) => planCall(t, c),
    recordPlanned: async (op: Parameters<IntegrityStore['recordPlanned']>[0]) => {
      const id = await t.nextSeq('operations')
      await t.put({
        pk: P.ops,
        sk: pad(id),
        id,
        runId: op.runId,
        type: op.type,
        status: 'planned',
        idempotencyKey: op.idempotencyKey ?? null,
        input: JSON.stringify(op.input ?? {}),
        detail: null,
        externalRef: null,
        plannedAt: now(),
      })
      return id
    },
    getOperation: async (id: number) => {
      const item = await t.get(P.ops, pad(id))
      return item && toOperation(item)
    },
    transitionOperation: (
      id: number,
      move: { from: string; to: string },
      extras?: TransitionExtras,
    ) => transition(t, id, move, extras),
    setOperationStatus: async (id: number, status: string, detail?: string) => {
      await t.update(P.ops, pad(id), {
        expr: 'SET #st = :s, detail = :d',
        cond: 'attribute_exists(pk)',
        names: { '#st': 'status' },
        values: { ':s': status, ':d': detail ?? null },
      })
    },
  }
}

const audit = (t: Table) => ({
  appendAudit: async (a: AuditRecord) => {
    await t.put(await auditItem(t, a))
  },
  listAudit: async (operationId: number): Promise<AuditEntry[]> =>
    (await t.query(P.audit(operationId))).map(i => ({
      operationId,
      actor: i['actor'] as string,
      action: i['action'] as string,
      detail: (i['detail'] as string | null) ?? null,
      createdAt: i['createdAt'] as string,
    })),
})

const runs = (t: Table) => ({
  runOperations: async (runId: string) => {
    const recorded = (await allOperations(t))
      .filter(o => o.runId === runId)
      .map((o): RecordedOperation => ({ runId, type: o.type, status: o.state, detail: o.detail }))
    const startedKeys = (await t.query(P.keys))
      .filter(k => k['runId'] === runId && k['status'] === 'started')
      .map(k => k.sk)
    return { recorded, startedKeys }
  },
  inFlightOperationIds: async () =>
    (await allOperations(t)).filter(o => o.state === 'in_flight').map(o => o.id),
  uncertainRunIds: async () => [
    ...new Set((await allOperations(t)).filter(o => o.state === 'uncertain').map(o => o.runId)),
  ],
})

const UNSETTLED = new Set(['planned', 'in_flight', 'uncertain'])
const PLAN_ATTEMPTS = 20

const asPlan = (op: Operation): CallPlan => ({
  planned: false,
  id: op.id,
  state: op.state,
  runId: op.runId,
})

/** The row this run recorded for the key, else the key's unsettled latest row. */
async function existingCall(t: Table, key: string, runId: string) {
  const own = await t.get(P.callKey(key), `RUN#${runId}`)
  const latest = own ?? (await t.get(P.callKey(key), 'LATEST'))
  const op = latest && (await t.get(P.ops, pad(latest['opId'] as number)))
  if (!op) return { latest }
  const found = toOperation(op)
  return own || UNSETTLED.has(found.state) ? { plan: asPlan(found) } : { latest }
}

const planWrites = (
  c: Parameters<IntegrityStore['planCall']>[0],
  id: number,
  previous: unknown,
): TxOp[] => {
  const pk = P.callKey(c.callKey)
  return [
    {
      put: {
        pk: P.ops,
        sk: pad(id),
        id,
        runId: c.runId,
        type: c.type,
        status: 'planned',
        idempotencyKey: c.idempotencyKey ?? null,
        input: JSON.stringify(c.input ?? {}),
        detail: null,
        externalRef: null,
        plannedAt: now(),
      },
      cond: 'attribute_not_exists(pk)',
    },
    { put: { pk, sk: `RUN#${c.runId}`, opId: id }, cond: 'attribute_not_exists(pk)' },
    {
      put: { pk, sk: 'LATEST', opId: id },
      cond: previous === undefined ? 'attribute_not_exists(pk)' : 'opId = :prev',
      ...(previous === undefined ? {} : { values: { ':prev': previous } }),
    },
  ]
}

/** Row + run pointer + latest pointer in one transaction; a lost condition re-reads the winner. */
async function planCall(t: Table, c: Parameters<IntegrityStore['planCall']>[0]): Promise<CallPlan> {
  for (let attempt = 1; attempt <= PLAN_ATTEMPTS; attempt++) {
    const { plan, latest } = await existingCall(t, c.callKey, c.runId)
    if (plan) return plan
    const id = await t.nextSeq('operations')
    try {
      if (await t.transact(planWrites(c, id, latest?.['opId']))) return { planned: true, id }
    } catch (e) {
      if (!(e instanceof StorageError && e.transient) || attempt === PLAN_ATTEMPTS) throw e
      await new Promise(r => setTimeout(r, Math.random() * 10 * attempt))
    }
  }
  throw new StorageError(`planCall ${c.callKey}: lost the plan ${PLAN_ATTEMPTS} times`)
}

async function claim(t: Table, key: string, runId: string) {
  const fresh = await t.put(
    { pk: P.keys, sk: key, runId, status: 'started' },
    'attribute_not_exists(pk)',
  )
  if (fresh) return 'claimed' as const
  const reclaimed = await t.update(P.keys, key, {
    expr: 'SET #s = :started, runId = :r',
    cond: '#s = :failed',
    names: { '#s': 'status' },
    values: { ':started': 'started', ':r': runId, ':failed': 'failed' },
  })
  if (reclaimed) return 'claimed' as const
  return (await t.get(P.keys, key))?.['status'] === 'done'
    ? ('already-done' as const)
    : ('blocked' as const)
}

async function settle(t: Table, key: string, status: 'done' | 'failed', op: KeyOperation) {
  const opWrite =
    op.kind === 'insert'
      ? ({ put: operationItem(await t.nextSeq('operations'), op.row) } as const)
      : ({
          update: { pk: P.ops, sk: pad(op.id) },
          expr: 'SET #st = :s',
          cond: 'attribute_exists(pk)',
          names: { '#st': 'status' },
          values: { ':s': op.status },
        } as const)
  const ok = await t.transact([
    {
      update: { pk: P.keys, sk: key },
      expr: 'SET #s = :s',
      cond: 'attribute_exists(pk)',
      names: { '#s': 'status' },
      values: { ':s': status },
    },
    opWrite,
  ])
  if (!ok) throw new StorageError(`settleKey ${key}: key or operation missing`)
}

const keys = (t: Table) => ({
  claimKey: (key: string, runId: string) => claim(t, key, runId),
  settleKey: (key: string, status: 'done' | 'failed', op: KeyOperation) =>
    settle(t, key, status, op),
  unblockKey: async (key: string) => {
    await t.update(P.keys, key, {
      expr: 'SET #s = :failed',
      cond: '#s = :started',
      names: { '#s': 'status' },
      values: { ':failed': 'failed', ':started': 'started' },
    })
  },
})

const manifests = (t: Table) => ({
  insertManifest: async (runId: string, manifestJson: string, verified: boolean) => {
    const id = await t.nextSeq('manifests')
    await t.put({ pk: P.manifests, sk: pad(id), runId, manifestJson, verified })
    return id
  },
  getManifestJson: async (id: number) =>
    (await t.get(P.manifests, pad(id)))?.['manifestJson'] as string | undefined,
  markManifestVerified: async (id: number) => {
    await t.update(P.manifests, pad(id), {
      expr: 'SET verified = :t',
      cond: 'attribute_exists(pk)',
      values: { ':t': true },
    })
  },
  hasVerifiedManifest: async (runId: string) =>
    (await t.query(P.manifests)).some(m => m['runId'] === runId && m['verified'] === true),
})

const reads = (t: Table) => ({
  uncertainCount: async () => ({
    available: true as const,
    value: (await allOperations(t)).filter(o => o.state === 'uncertain').length,
  }),
  /** Backups are infrastructure (point-in-time recovery), not recorded in the table. */
  lastBackupAt: async () => UNAVAILABLE,
  uncertainList: async () => ({
    available: true as const,
    value: (await allOperations(t))
      .filter(o => o.state === 'uncertain')
      .map(o => ({ id: o.id, type: o.type, keyed: o.idempotencyKey !== null })),
  }),
  failuresSince: async (since: Date) => ({
    available: true as const,
    value: (await t.query(P.ops, '', ['runId', 'type', 'status', 'plannedAt']))
      .map(i => ({
        runId: i['runId'] as string,
        type: i['type'] as string,
        state: i['status'] as OperationStatus,
        at: i['plannedAt'] as string,
      }))
      .filter(
        (o): o is OperationFailure =>
          (o.state === 'failed' || o.state === 'uncertain') && o.at >= since.toISOString(),
      ),
  }),
})

/** DynamoDB implementation of the integrity port. */
export const integrityStore = (t: Table): IntegrityStore =>
  ({
    ...ledger(t),
    ...audit(t),
    ...runs(t),
    ...keys(t),
    ...manifests(t),
    ...reads(t),
  }) as IntegrityStore
