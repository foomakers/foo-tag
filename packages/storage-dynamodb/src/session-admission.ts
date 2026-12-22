import type { AdmissionStore, QueuedJob, RefusalRow } from '@learnn/shared'
import type { Item, Table, TxOp } from './client.js'
import { P, pad } from './keys.js'

const job = (i: Item): QueuedJob => ({
  seq: i['seq'] as number,
  ref: i['ref'] as string,
  payloadJson: i['payload'] as string,
})

const refusalItem = (r: RefusalRow): Item => ({
  pk: P.jobRefusals,
  sk: r.ref,
  channelId: r.channelId,
  threadTs: r.threadTs,
  text: r.text,
})

const queue = (t: Table) => ({
  isOpen: () => true,
  enqueue: async (ref: string, payloadJson: string) => {
    const seq = await t.nextSeq('queue')
    await t.put({ pk: P.queue, sk: pad(seq), seq, ref, payload: payloadJson })
    const position = (await t.query(P.queue)).filter(i => (i['seq'] as number) <= seq).length
    return { seq, position }
  },
  queueHead: async () => {
    const head = (await t.query(P.queue))[0]
    return head && job(head)
  },
  queuedRefs: async () => (await t.query(P.queue)).map(i => i['ref'] as string),
  queuedCount: async () => (await t.query(P.queue)).length,
  cancel: async (ref: string) => {
    const item = (await t.query(P.queue)).find(i => i['ref'] === ref)
    return item ? t.delete(P.queue, item.sk, 'attribute_exists(pk)') : false
  },
})

const handoffs = (t: Table) => ({
  handoff: async (seq: number, { deferred, refusal }: Parameters<AdmissionStore['handoff']>[1]) => {
    const queued = await t.get(P.queue, pad(seq))
    if (!queued) return false
    const ops: TxOp[] = [{ del: { pk: P.queue, sk: pad(seq) }, cond: 'attribute_exists(pk)' }]
    if (deferred) ops.push({ put: { ...queued, pk: P.starting } })
    if (refusal) ops.push({ put: refusalItem(refusal) })
    return t.transact(ops)
  },
  markOpening: async (seq: number, refusal?: RefusalRow) => {
    const starting = await t.get(P.starting, pad(seq))
    if (!starting) return 'gone' as const
    const write: TxOp = refusal
      ? { put: refusalItem(refusal) }
      : { put: { pk: P.unconfirmed, sk: starting['ref'] as string, payload: starting['payload'] } }
    const ok = await t.transact([
      { del: { pk: P.starting, sk: pad(seq) }, cond: 'attribute_exists(pk)' },
      write,
    ])
    if (!ok) return 'gone' as const
    return refusal ? ('refused' as const) : ('opened' as const)
  },
  acknowledge: async (ref: string) => {
    await t.delete(P.unconfirmed, ref)
  },
})

const recovery = (t: Table) => ({
  unconfirmedStarts: async () => (await t.query(P.unconfirmed)).map(i => i.sk),
  restoreStarting: async () => {
    for (const s of await t.query(P.starting))
      await t.transact([
        { del: { pk: P.starting, sk: s.sk }, cond: 'attribute_exists(pk)' },
        { put: { ...s, pk: P.queue }, cond: 'attribute_not_exists(pk)' },
      ])
  },
  setActiveSkills: async (active: number) => {
    await t.put({ pk: P.admission, sk: 'status', activeSkills: active })
  },
  listRefusals: async (): Promise<RefusalRow[]> =>
    (await t.query(P.jobRefusals)).map(i => ({
      ref: i.sk,
      channelId: i['channelId'] as string,
      threadTs: i['threadTs'] as string,
      text: i['text'] as string,
    })),
  deleteRefusal: async (ref: string) => {
    await t.delete(P.jobRefusals, ref)
  },
})

export const admissionStore = (t: Table): AdmissionStore => ({
  ...queue(t),
  ...handoffs(t),
  ...recovery(t),
})
