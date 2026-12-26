import { randomUUID } from 'node:crypto'
import {
  ATOMIC_WRITE_LIMIT,
  StorageError,
  type DeliveryRow,
  type InputCandidate,
  type InputKey,
  type LegacyThreadQueue,
  type MessageKey,
  type MessageOrigin,
  type Origin,
  type PendingInputs,
  type PrepareInput,
  type ThreadKey,
} from '@learnn/shared'
import type { Item, Table, TxOp } from './client.js'
import {
  closeClaim,
  getInput,
  isPendingInput,
  leaseOne,
  releaseLease,
  type InputRow,
} from './collab-claims.js'
import { dropHistory, inputSk, toCandidate } from './collab-inputs.js'
import { newerEdit } from './edits.js'
import { P, pad } from './keys.js'

const S = { '#s': 'state' }

/** A pending row joined with its registered input (when it has one). */
interface Row {
  p: Item
  input: InputRow | undefined
}

const live = (i: Item): boolean => i['revokedAt'] === undefined && i['consumedAt'] === undefined

async function join(t: Table, p: Item): Promise<Row> {
  const index =
    p['inputId'] === undefined ? undefined : await t.get(P.inputIndex, pad(p['inputId'] as number))
  const input = index && (await getInput(t, index['inputSk'] as string))
  return { p, input: input?.['id'] === p['inputId'] ? input : undefined }
}

/** The job's rows (FIFO by seq) whose input is live and not leased; standalone rows always. */
async function pendingRows(t: Table, jobId: string): Promise<Row[]> {
  const rows = await Promise.all(
    (await t.query(P.pending)).filter(p => p['jobId'] === jobId).map(p => join(t, p)),
  )
  return rows.filter(r => r.p['inputId'] === undefined || (r.input && isPendingInput(r.input)))
}

const unset = (v: unknown, expected: unknown): boolean => v === undefined || v === expected

/** Standalone-message match (rows queued without a registered input). */
function standalone(p: Item, channelId: string, messageTs: string, change?: MessageKey): boolean {
  if (p['inputId'] !== undefined || p['channelId'] !== channelId || p['messageTs'] !== messageTs)
    return false
  if (!change) return unset(p['teamId'], undefined)
  return (
    unset(p['teamId'], change.teamId) &&
    unset(p['threadTs'], change.threadTs ?? messageTs) &&
    unset(p['authorId'], change.userId)
  )
}

function belongsToLegacyThread(p: Item, thread?: LegacyThreadQueue): boolean {
  return (
    !!thread &&
    p['jobId'] === thread.jobId &&
    p['teamId'] === thread.teamId &&
    p['channelId'] === thread.channelId &&
    p['threadTs'] === thread.threadTs
  )
}

async function recordParticipant(t: Table, o: MessageOrigin): Promise<void> {
  if (!o.teamId || !o.channelId || !o.threadTs || !o.userId) return
  try {
    await t.put(
      { pk: P.participants, sk: `${o.teamId}#${o.channelId}#${o.threadTs}#${o.userId}`, ...o },
      'attribute_not_exists(pk)',
    )
  } catch {
    // Participant telemetry is optional. The queued input must survive its failure.
  }
}

interface Entry {
  jobId: string
  text: string
  origin?: Origin | undefined
  botUserId?: string | undefined
}

function pendingItem(seq: number, e: Entry): Item {
  const base = { pk: P.pending, sk: pad(seq), seq, jobId: e.jobId, botUserId: e.botUserId }
  if (e.origin && 'inputId' in e.origin) return { ...base, text: '', inputId: e.origin.inputId }
  const o: MessageOrigin = e.origin ?? {}
  return {
    ...base,
    text: e.text,
    channelId: o.channelId,
    messageTs: o.messageTs,
    teamId: o.teamId,
    threadTs: o.threadTs,
    authorId: o.userId,
  }
}

/** A live, queued input of the conversation (pending or leased). */
const inConversation = (input: Item, c: ThreadKey): boolean =>
  input['teamId'] === c.teamId &&
  input['channelId'] === c.channelId &&
  input['threadTs'] === c.threadTs &&
  live(input) &&
  (input['state'] === 'pending' || input['state'] === 'leased')

export class DynamoPendingInputs implements PendingInputs {
  constructor(private readonly t: Table) {}

  /** Appends serialise per job on a tail marker, so exactly one sees the queue empty. */
  async append(jobId: string, text: string, origin?: Origin, botUserId?: string): Promise<boolean> {
    for (let attempt = 0; attempt < 50; attempt++) {
      const tail = await this.t.get(P.pendingTail, jobId)
      const first = (await pendingRows(this.t, jobId)).length === 0
      const seq = await this.t.nextSeq('pending')
      const marker = { pk: P.pendingTail, sk: jobId, seq }
      const ok = await this.t.transact([
        { put: pendingItem(seq, { jobId, text, origin, botUserId }) },
        tail
          ? { put: marker, cond: 'seq = :seen', values: { ':seen': tail['seq'] } }
          : { put: marker, cond: 'attribute_not_exists(pk)' },
      ])
      if (ok) {
        if (!(origin && 'inputId' in origin)) await recordParticipant(this.t, origin ?? {})
        return first
      }
    }
    throw new StorageError('append kept conflicting', { transient: true })
  }

  async takeNext(conversation: ThreadKey): Promise<InputCandidate | undefined> {
    for (const p of await this.t.query(P.pending)) {
      const { input } = await join(this.t, p)
      if (!input || !inConversation(input, conversation)) continue
      const token = randomUUID()
      if (!(await leaseOne(this.t, input, token))) return undefined
      // An edit can commit after the join. Return the current text only while we own the lease.
      const current = await getInput(this.t, input.sk)
      return current?.claim?.['leaseToken'] === token && live(current)
        ? toCandidate(current)
        : undefined
    }
    return undefined
  }

  async release(input: InputKey): Promise<boolean> {
    const row = await getInput(this.t, inputSk(input))
    return row ? releaseLease(this.t, row) : false
  }

  async edit(
    channelId: string,
    messageTs: string,
    text: string,
    change?: MessageKey,
  ): Promise<'replaced' | 'unknown'> {
    const row = (await this.t.query(P.pending)).find(p =>
      standalone(p, channelId, messageTs, change),
    )
    const prev = row?.['editedTs'] as string | undefined
    if (!row || !newerEdit(prev, change?.editedTs)) return 'unknown'
    const done = await this.t.update(row.pk, row.sk, editUpdate(row, text, prev, change))
    return done ? 'replaced' : 'unknown'
  }

  async remove(
    channelId: string,
    messageTs: string,
    change?: MessageKey,
  ): Promise<'removed' | 'unknown'> {
    const rows = (await this.t.query(P.pending)).filter(p =>
      standalone(p, channelId, messageTs, change),
    )
    for (const r of rows) await this.t.delete(r.pk, r.sk)
    return rows.length > 0 ? 'removed' : 'unknown'
  }

  async listPending(jobId: string): Promise<string[]> {
    return (await pendingRows(this.t, jobId)).map(r => (r.input?.['text'] ?? r.p['text']) as string)
  }

  async countPending(
    jobId: string,
    previousId?: string,
    legacyThread?: LegacyThreadQueue,
  ): Promise<number> {
    const ids = new Set([jobId, previousId ?? jobId])
    return (await this.t.query(P.pending)).filter(
      p => ids.has(p['jobId'] as string) || belongsToLegacyThread(p, legacyThread),
    ).length
  }

  async clearPending(jobId: string): Promise<void> {
    for (const p of (await this.t.query(P.pending)).filter(p => p['jobId'] === jobId))
      await this.t.delete(p.pk, p.sk)
  }

  /** Claims and queue-link drops of one batch in ONE write; retried until no row is left to claim. */
  async takePending(jobId: string, prepare: PrepareInput = text => text): Promise<string[]> {
    const texts: string[] = []
    // Discard can touch the link, input, history, index and claim.
    const batchSize = Math.floor(ATOMIC_WRITE_LIMIT / 5)
    let conflicts = 0
    while (conflicts < 50) {
      const rows = (await pendingRows(this.t, jobId)).slice(0, batchSize)
      const batch = this.plan(rows, prepare)
      if (batch.ops.length === 0 || (await this.t.transact(batch.ops))) {
        texts.push(...batch.texts)
        if (rows.length < batchSize) break
      } else conflicts++
    }
    await this.dropSettled(jobId)
    return texts
  }

  private plan(rows: Row[], prepare: PrepareInput): { ops: TxOp[]; texts: string[] } {
    const ops: TxOp[] = []
    const texts: string[] = []
    for (const { p, input } of rows) {
      const text = prepare(
        (input?.['text'] ?? p['text']) as string,
        p['botUserId'] as string | undefined,
      )
      const drop: TxOp = { del: { pk: p.pk, sk: p.sk } }
      if (input) ops.push(closeClaim(input, 'pending'))
      if (text === undefined) {
        ops.push(drop)
        if (input) {
          ops.push({
            del: { pk: input.pk, sk: input.sk },
            cond: 'id = :id AND #s = :p',
            names: S,
            values: { ':id': input['id'], ':p': 'pending' },
          })
          ops.push({ del: { pk: P.inputIndex, sk: pad(input['id'] as number) } })
          ops.push(dropHistory(input))
        }
      } else if (!input) {
        ops.push(drop)
        texts.push(text)
      } else {
        ops.push(drop, claim(input))
        texts.push(text)
      }
    }
    return { ops, texts }
  }

  /** Queue links of this job whose input is no longer live (consumed, revoked or gone). */
  private async dropSettled(jobId: string): Promise<void> {
    for (const p of (await this.t.query(P.pending)).filter(p => p['jobId'] === jobId)) {
      if (p['inputId'] === undefined) continue
      const { input } = await join(this.t, p)
      if (!input || !live(input)) await this.t.delete(p.pk, p.sk)
    }
  }

  async forDelivery(
    jobId: string,
    previousId?: string,
    legacyThread?: LegacyThreadQueue,
  ): Promise<DeliveryRow[]> {
    if ((previousId && previousId !== jobId) || legacyThread) {
      const rows = (await this.t.query(P.pending)).filter(
        p =>
          (previousId !== undefined && p['jobId'] === previousId) ||
          belongsToLegacyThread(p, legacyThread),
      )
      for (const p of rows)
        await this.t.update(p.pk, p.sk, {
          expr: 'SET jobId = :j',
          cond: 'jobId = :previous',
          values: { ':j': jobId, ':previous': p['jobId'] },
        })
    }
    await this.dropAccepted(jobId)
    const rows = (await this.t.query(P.pending)).filter(p => p['jobId'] === jobId)
    return rows.map(p => this.deliveryRow(p))
  }

  private deliveryRow(p: Item): DeliveryRow {
    const seq = p['seq'] as number
    const key = pad(seq)
    return {
      id: seq,
      text: p['text'] as string,
      inDoubt: async () => (await this.t.get(P.deliveries, key))?.['state'] === 'sending',
      begin: async () => {
        await this.t.put({ pk: P.deliveries, sk: key, state: 'sending' })
      },
      release: async () => {
        await this.t.delete(P.deliveries, key)
      },
      accept: async () => {
        await this.t.update(P.deliveries, key, {
          expr: 'SET #s = :a',
          cond: 'attribute_exists(pk)',
          names: S,
          values: { ':a': 'accepted' },
        })
      },
      acknowledge: async () => {
        await this.t.transact([
          { del: { pk: P.pending, sk: key } },
          { del: { pk: P.deliveries, sk: key } },
        ])
      },
    }
  }

  /** Rows the provider accepted whose deletion failed are done: never resend them. */
  private async dropAccepted(jobId: string): Promise<void> {
    const rows = await this.t.query(P.pending)
    const mine = new Set(rows.filter(p => p['jobId'] === jobId).map(p => p.sk))
    const live = new Set(rows.map(p => p.sk))
    for (const d of await this.t.query(P.deliveries)) {
      if (d['state'] === 'accepted' && mine.has(d.sk)) await this.t.delete(P.pending, d.sk)
      if (!live.has(d.sk) || (d['state'] === 'accepted' && mine.has(d.sk)))
        await this.t.delete(d.pk, d.sk)
    }
  }
}

const claim = (input: Item): TxOp => ({
  update: { pk: input.pk, sk: input.sk },
  expr: 'SET #s = :k, consumedAt = :now',
  cond: 'id = :id AND #s = :p AND attribute_not_exists(revokedAt) AND attribute_not_exists(consumedAt)',
  names: S,
  values: {
    ':id': input['id'],
    ':k': 'consumed',
    ':p': 'pending',
    ':now': new Date().toISOString(),
  },
})

function editUpdate(row: Item, text: string, prev: string | undefined, change?: MessageKey) {
  return {
    expr: 'SET priorText = #t, #t = :t, editedTs = :e, botUserId = :b',
    cond: prev === undefined ? 'attribute_not_exists(editedTs)' : 'editedTs = :prev',
    names: { '#t': 'text' },
    values: {
      ':t': text,
      ':e': change?.editedTs ?? null,
      ':b': change?.botUserId ?? row['botUserId'] ?? null,
      ...(prev === undefined ? {} : { ':prev': prev }),
    },
  }
}
