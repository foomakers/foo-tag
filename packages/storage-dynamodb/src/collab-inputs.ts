import { randomUUID } from 'node:crypto'
import {
  ATOMIC_WRITE_LIMIT,
  StorageError,
  type ClosedRepositoryNotice,
  type ConversationQuery,
  type DeliveredHistoryQuery,
  type EditOutcome,
  type InputCandidate,
  type InputKey,
  type InputStore,
  type MessageKey,
  type RegisterResult,
  type RemoveOutcome,
  type ThreadKey,
} from '@learnn/shared'
import type { Item, Table, TxOp } from './client.js'
import { newerEdit } from './edits.js'
import { P, pad } from './keys.js'

export const inputSk = (k: InputKey): string => `${k.teamId}#${k.channelId}#${k.eventId}`

const threadKey = (thread: ThreadKey): string =>
  JSON.stringify([thread.teamId, thread.channelId, thread.threadTs])

const followPartition = (thread: ThreadKey): string => `${P.threadFollows}#${threadKey(thread)}`
const mentionSk = (ms: number): string => String(ms).padStart(16, '0')

const historyPartition = (thread: ThreadKey): string => `${P.inputHistory}#${threadKey(thread)}`

function historySk({ eventTs, eventId }: Pick<InputCandidate, 'eventTs' | 'eventId'>): string {
  const [seconds = '0', micros = ''] = (eventTs || '0').split('.')
  return `${seconds.padStart(16, '0')}.${micros.padEnd(6, '0')}#${eventId}`
}

function historyPointer(input: InputCandidate, id: number) {
  return { pk: historyPartition(input), sk: historySk(input), inputSk: inputSk(input), id }
}

export function dropHistory(row: Item): TxOp {
  const input = toCandidate(row)
  return { del: { pk: historyPartition(input), sk: historySk(input) } }
}

const S = { '#s': 'state' }
const LIVE = 'attribute_not_exists(revokedAt) AND attribute_not_exists(consumedAt)'
const LEASE_ATTEMPTS = 3
const REGISTER_ATTEMPTS = 20
const INPUT_SEQUENCE = { pk: 'SEQ', sk: 'inputs' }

const isPendingInput = (row: Item): boolean =>
  row['state'] === 'pending' && row['revokedAt'] === undefined && row['consumedAt'] === undefined

const validationAfterChange = (error: StorageError, rows: Item[], pending: Item[]): boolean =>
  (error.cause as { name?: string } | undefined)?.name === 'ValidationException' &&
  (rows.length !== pending.length || !rows.every(isPendingInput))

/** Claimed, never confirmed and not closed: possibly sent. */
export const isUncertainNotice = (i: Item): boolean =>
  i['repositoryNoticeClaimedAt'] !== undefined &&
  i['repositoryNoticeConfirmed'] === undefined &&
  i['repositoryNoticeClosedAt'] === undefined

const revisionCondition = (previous: string | null | undefined) =>
  previous === undefined
    ? { condition: 'attribute_not_exists(editedTs)', values: {} }
    : { condition: 'editedTs = :prev', values: { ':prev': previous } }

export const toCandidate = (i: Item): InputCandidate => ({
  teamId: i['teamId'] as string,
  channelId: i['channelId'] as string,
  eventId: i['eventId'] as string,
  threadTs: i['threadTs'] as string,
  text: i['text'] as string,
  ...(i['authorId'] === undefined ? {} : { authorId: i['authorId'] as string }),
  ...(i['eventTs'] === '' ? {} : { eventTs: i['eventTs'] as string }),
  ...(i['messageTs'] === undefined ? {} : { messageTs: i['messageTs'] as string }),
  ...(typeof i['addressed'] === 'boolean' && { addressed: i['addressed'] }),
  ...(i['attachmentNoticePending'] === true ? { attachmentNoticePending: true } : {}),
  ...(i['passive'] === true ? { passive: true } : {}),
})

const byEvent = (a: Item, b: Item): number =>
  (a['eventTs'] as string).localeCompare(b['eventTs'] as string, 'en') ||
  (a['eventId'] as string).localeCompare(b['eventId'] as string, 'en')

const inThread = (i: Item, c: ThreadKey): boolean =>
  i['teamId'] === c.teamId && i['channelId'] === c.channelId && i['threadTs'] === c.threadTs

export async function pendingLinks(t: Table, inputId: number): Promise<Item[]> {
  return (await t.query(P.pending)).filter(p => p['inputId'] === inputId)
}

export class DynamoInputStore implements InputStore {
  constructor(private readonly t: Table) {}

  private all = (): Promise<Item[]> => this.t.query(P.inputs)

  private async registeredThrough(): Promise<number> {
    const row = await this.t.get<Item & { n: number }>(INPUT_SEQUENCE.pk, INPUT_SEQUENCE.sk)
    return row?.n ?? 0
  }

  private async find(key: MessageKey): Promise<Item | undefined> {
    if (key.messageTs === '') return undefined
    return (await this.all()).find(
      i =>
        i['teamId'] === key.teamId &&
        i['channelId'] === key.channelId &&
        i['messageTs'] === key.messageTs &&
        i['revokedAt'] === undefined &&
        (key.threadTs === undefined || i['threadTs'] === key.threadTs),
    )
  }

  private async findForChange(key: MessageKey) {
    const row = await this.find(key)
    if (!row || (row['authorId'] && row['authorId'] !== key.userId)) return undefined
    const delivered =
      row['consumedAt'] !== undefined || (row['state'] !== 'pending' && row['state'] !== 'leased')
    return { row, delivered }
  }

  async findByMessageTs(key: MessageKey): Promise<InputCandidate | undefined> {
    const row = await this.find(key)
    return row && toCandidate(row)
  }

  async edit(key: MessageKey, text: string): Promise<EditOutcome> {
    const found = await this.findForChange(key)
    if (!found) return 'unknown'
    const { row } = found
    if (row['passive'] === true) return this.editPassive(row, text, key.editedTs)
    if (found.delivered) return 'acted-on'
    const prev = row['editedTs'] as string | undefined
    if (!newerEdit(prev, key.editedTs)) return 'unknown'
    const revision = revisionCondition(prev)
    const ops: TxOp[] = [
      {
        update: { pk: row.pk, sk: row.sk },
        expr: 'SET priorText = #t, #t = :t, editedTs = :e',
        cond: `(#s = :p OR #s = :l) AND attribute_not_exists(consumedAt) AND ${revision.condition}`,
        names: { ...S, '#t': 'text' },
        values: {
          ':t': text,
          ':e': key.editedTs ?? null,
          ':p': 'pending',
          ':l': 'leased',
          ...revision.values,
        },
      },
    ]
    if (key.botUserId)
      for (const link of await pendingLinks(this.t, row['id'] as number))
        ops.push({
          update: { pk: link.pk, sk: link.sk },
          expr: 'SET botUserId = :b',
          values: { ':b': key.botUserId },
        })
    return (await this.t.transact(ops)) ? 'replaced' : 'unknown'
  }

  private async editPassive(row: Item, text: string, editedTs?: string): Promise<EditOutcome> {
    const prev = row['editedTs'] as string | null | undefined
    if (!newerEdit(prev ?? undefined, editedTs)) return 'unknown'
    const revision = revisionCondition(prev)
    const result = await this.t.update(row.pk, row.sk, {
      expr: 'SET #t = :t, editedTs = :e',
      cond: `#s = :c AND ${LIVE} AND ${revision.condition}`,
      names: { ...S, '#t': 'text' },
      values: {
        ':t': text,
        ':e': editedTs ?? null,
        ':c': 'completed',
        ...revision.values,
      },
    })
    return result ? 'replaced' : 'unknown'
  }

  async remove(key: MessageKey): Promise<RemoveOutcome> {
    const found = await this.findForChange(key)
    if (!found) return 'unknown'
    const { row } = found
    if (found.delivered) {
      await this.t.update(row.pk, row.sk, {
        expr: 'SET revokedAt = :now',
        cond: 'attribute_not_exists(revokedAt)',
        values: { ':now': new Date().toISOString() },
      })
      return 'revoked'
    }
    const links = await pendingLinks(this.t, row['id'] as number)
    await this.t.transact([
      { del: { pk: row.pk, sk: row.sk } },
      { del: { pk: P.inputIndex, sk: pad(row['id'] as number) } },
      dropHistory(row),
      ...links.map((l): TxOp => ({ del: { pk: l.pk, sk: l.sk } })),
    ])
    return 'removed'
  }

  async recordMention(thread: ThreadKey, mentionedAtMs: number): Promise<void> {
    await this.t.put({ pk: followPartition(thread), sk: mentionSk(mentionedAtMs) })
  }

  async isFollowing(thread: ThreadKey, atMs: number, durationMs: number): Promise<boolean> {
    const first = Math.max(0, Math.floor(atMs - durationMs) + 1)
    const last = Math.floor(atMs)
    if (first > last) return false
    const page = await this.t.queryPage(followPartition(thread), {
      sort: { first: mentionSk(first), last: mentionSk(last) },
      limit: 1,
    })
    if (page.items.length > 0) return true
    // Keep windows recorded by the previous single-timestamp layout.
    const row = await this.t.get<Item & { mentionedAtMs: number }>(
      P.threadFollows,
      threadKey(thread),
    )
    return row !== undefined && atMs >= row.mentionedAtMs && atMs - row.mentionedAtMs < durationMs
  }

  async hasAddressed(key: ThreadKey & { authorId: string }): Promise<boolean> {
    return (await this.all()).some(
      i =>
        inThread(i, key) &&
        i['authorId'] === key.authorId &&
        i['revokedAt'] === undefined &&
        i['passive'] !== true,
    )
  }

  async rejectWithRepositoryNotice(input: InputKey, text: string): Promise<boolean> {
    const row = await this.t.get(P.inputs, inputSk(input))
    if (!row || (row['state'] !== 'pending' && row['state'] !== 'leased')) return false
    const links = await pendingLinks(this.t, row['id'] as number)
    return this.t.transact([
      {
        update: { pk: row.pk, sk: row.sk },
        expr: 'SET #s = :c, handled = :t, consumedAt = :now, revokedAt = :now, repositoryNotice = :text',
        cond: `#s IN (:p, :l) AND ${LIVE}`,
        names: S,
        values: {
          ':p': 'pending',
          ':l': 'leased',
          ':c': 'completed',
          ':t': true,
          ':now': new Date().toISOString(),
          ':text': text,
        },
      },
      ...links.map((l): TxOp => ({ del: { pk: l.pk, sk: l.sk } })),
    ])
  }

  async claimRepositoryNotice(
    input: InputKey,
    claimId: string,
  ): Promise<string | false | undefined> {
    const sk = inputSk(input)
    const claim = await this.t.update(P.inputs, sk, {
      expr: 'SET repositoryNoticeClaimed = :claimed, repositoryNoticeClaimedAt = :now',
      cond: 'attribute_exists(repositoryNotice) AND attribute_not_exists(repositoryNoticeConfirmed) AND attribute_not_exists(repositoryNoticeClosedAt) AND (attribute_not_exists(repositoryNoticeClaimed) OR repositoryNoticeClaimed = :claimed)',
      values: { ':claimed': claimId, ':now': new Date().toISOString() },
    })
    if (claim) return claim['repositoryNotice'] as string
    return (await this.t.get(P.inputs, sk))?.['repositoryNotice'] === undefined ? undefined : false
  }

  async releaseRepositoryNotice(input: InputKey, claimId: string): Promise<void> {
    await this.t.update(P.inputs, inputSk(input), {
      expr: 'REMOVE repositoryNoticeClaimed, repositoryNoticeClaimedAt',
      cond: 'repositoryNoticeClaimed = :claimed AND attribute_not_exists(repositoryNoticeClosedAt)',
      values: { ':claimed': claimId },
    })
  }

  async confirmRepositoryNotice(input: InputKey, claimId: string): Promise<void> {
    await this.t.update(P.inputs, inputSk(input), {
      expr: 'SET repositoryNoticeConfirmed = :t',
      cond: 'repositoryNoticeClaimed = :claimed',
      values: { ':claimed': claimId, ':t': true },
    })
  }

  async closeUncertainRepositoryNotices(
    thread: ThreadKey,
    { operatorId, declaration }: { operatorId: string; declaration: string },
  ): Promise<ClosedRepositoryNotice[]> {
    const closedAt = new Date().toISOString()
    const rows = (await this.t.query(P.inputs)).filter(
      i => inThread(i, thread) && isUncertainNotice(i),
    )
    const closed: ClosedRepositoryNotice[] = []
    for (const row of rows) {
      // The read is only a candidate list: a confirmed, released or closed notice fails the write.
      const written = await this.t.update(row.pk, row.sk, {
        expr: 'SET repositoryNoticeClosedBy = :by, repositoryNoticeClosedAt = :at, repositoryNoticeDeclaration = :declaration',
        cond: 'attribute_exists(repositoryNoticeClaimed) AND attribute_not_exists(repositoryNoticeConfirmed) AND attribute_not_exists(repositoryNoticeClosedAt)',
        values: { ':by': operatorId, ':at': closedAt, ':declaration': declaration },
      })
      if (!written) continue
      const { teamId, channelId, threadTs, eventId } = toCandidate(written)
      closed.push({
        teamId,
        channelId,
        threadTs,
        eventId,
        closedBy: operatorId,
        closedAt,
        declaration,
      })
    }
    return closed
  }

  async markProcessed(input: InputKey): Promise<void> {
    await this.t.update(P.inputs, inputSk(input), {
      expr: 'SET handled = :t, #s = :c',
      cond: 'attribute_exists(pk)',
      names: S,
      values: { ':t': true, ':c': 'completed' },
    })
  }

  private move(
    input: InputKey,
    spec: { from: string; set: string; values: Record<string, unknown>; live?: boolean },
  ): Promise<Item | undefined> {
    return this.t.update(P.inputs, inputSk(input), {
      expr: `SET ${spec.set}`,
      cond: `#s = :from${spec.live === false ? '' : ` AND ${LIVE}`}`,
      names: S,
      values: { ':from': spec.from, ...spec.values },
    })
  }

  lease = async (input: InputKey): Promise<boolean> =>
    (await this.move(input, { from: 'pending', set: '#s = :l', values: { ':l': 'leased' } })) !==
    undefined

  consume = async (input: InputKey): Promise<boolean> =>
    (await this.consumeText(input)) !== undefined

  async consumeText(
    input: InputKey,
    accept?: (text: string) => boolean,
  ): Promise<string | undefined> {
    const row = await this.t.get(P.inputs, inputSk(input))
    if (!row) return undefined
    if (accept && !accept(row['text'] as string)) return undefined
    const links = await pendingLinks(this.t, row['id'] as number)
    const ok = await this.t.transact([
      {
        update: { pk: row.pk, sk: row.sk },
        expr: 'SET #s = :k, consumedAt = :now',
        cond: `#s = :l AND ${LIVE}`,
        names: S,
        values: { ':k': 'consumed', ':l': 'leased', ':now': new Date().toISOString() },
      },
      ...links.map((l): TxOp => ({ del: { pk: l.pk, sk: l.sk } })),
    ])
    return ok ? (row['text'] as string) : undefined
  }

  complete = async (input: InputKey): Promise<boolean> =>
    (await this.move(input, {
      from: 'consumed',
      set: '#s = :c, handled = :t',
      values: { ':c': 'completed', ':t': true },
      live: false,
    })) !== undefined

  async leaseConversation(conv: ThreadKey): Promise<InputCandidate[]> {
    const cutoff = await this.registeredThrough()
    let pending = (await this.all())
      .filter(i => inThread(i, conv) && isPendingInput(i) && (i['id'] as number) <= cutoff)
      .sort(byEvent)
      .slice(0, ATOMIC_WRITE_LIMIT)
    if (pending.length === 0) return []

    const leaseToken = randomUUID()
    // Retries are confined to the original rows, even if an event ID was registered again.
    const batch = new Set(pending.map(row => row['id']))
    for (let attempt = 0; attempt < LEASE_ATTEMPTS; attempt++) {
      const ops = pending.map<TxOp>(row => ({
        update: { pk: row.pk, sk: row.sk },
        expr: 'SET #s = :leased, leaseToken = :token',
        cond: `#s = :pending AND id = :id AND ${LIVE}`,
        names: S,
        values: {
          ':pending': 'pending',
          ':leased': 'leased',
          ':id': row['id'],
          ':token': leaseToken,
        },
      }))
      const result = await this.t.transact(ops).catch((error: unknown) => {
        if (!(error instanceof StorageError)) throw error
        return error.transient ? false : error
      })
      if (result === true) return pending.map(toCandidate)

      // A terminal SDK error can still follow a committed transaction.
      const rows = (await this.all()).filter(row => batch.has(row['id']))
      const won = rows.filter(row => row['leaseToken'] === leaseToken)
      if (won.length > 0) return won.sort(byEvent).map(toCandidate)
      if (result instanceof StorageError && !validationAfterChange(result, rows, pending))
        throw result
      if (rows.some(row => row['state'] === 'leased')) return []
      pending = rows.filter(isPendingInput).sort(byEvent)
      if (pending.length === 0) return []
    }
    throw new StorageError('conversation lease kept conflicting', { transient: true })
  }

  async recoverLeased(): Promise<number> {
    let n = 0
    for (const i of await this.all()) {
      if (i['state'] !== 'leased' || i['revokedAt'] !== undefined || i['consumedAt'] !== undefined)
        continue
      if (
        await this.t.update(i.pk, i.sk, {
          expr: 'SET #s = :p REMOVE leaseToken',
          cond: `#s = :l AND ${LIVE}`,
          names: S,
          values: { ':p': 'pending', ':l': 'leased' },
        })
      )
        n += 1
    }
    return n
  }

  async pendingCount(channelId: string, threadTs: string): Promise<number> {
    return (await this.all()).filter(
      i =>
        i['channelId'] === channelId &&
        i['threadTs'] === threadTs &&
        i['handled'] === false &&
        i['revokedAt'] === undefined,
    ).length
  }

  async register(input: InputCandidate): Promise<RegisterResult> {
    const passive = input.passive === true
    const sk = inputSk(input)
    for (let attempt = 0; attempt < REGISTER_ATTEMPTS; attempt++) {
      const previous = await this.registeredThrough()
      const id = previous + 1
      const ok = await this.t
        .transact([
          {
            update: INPUT_SEQUENCE,
            expr: 'SET #n = :id',
            cond: 'attribute_not_exists(pk) OR #n = :previous',
            names: { '#n': 'n' },
            values: { ':id': id, ':previous': previous },
          },
          {
            put: {
              pk: P.inputs,
              sk,
              id,
              teamId: input.teamId,
              channelId: input.channelId,
              eventId: input.eventId,
              threadTs: input.threadTs,
              text: input.text,
              authorId: input.authorId,
              eventTs: input.eventTs ?? '',
              messageTs: input.messageTs ?? input.eventTs,
              attachmentNoticePending: input.attachmentNoticePending ?? false,
              addressed: input.addressed,
              state: passive ? 'completed' : 'pending',
              handled: passive,
              ...(passive && { passive }),
            },
            cond: 'attribute_not_exists(pk)',
          },
          { put: { pk: P.inputIndex, sk: pad(id), inputSk: sk } },
          { put: historyPointer(input, id) },
        ])
        .catch((error: unknown) => {
          if (error instanceof StorageError && error.transient) return false
          throw error
        })
      if (ok) return { isNew: true, inputId: id }
      if (await this.t.get(P.inputs, sk)) return { isNew: false }
    }
    throw new StorageError('input registration kept conflicting', { transient: true })
  }

  async takeAttachmentNotice(input: InputKey): Promise<boolean> {
    const done = await this.t.update(P.inputs, inputSk(input), {
      expr: 'SET attachmentNoticePending = :f',
      cond: 'attachmentNoticePending = :t',
      values: { ':f': false, ':t': true },
    })
    return done !== undefined
  }

  async restoreAttachmentNotice(input: InputKey): Promise<void> {
    await this.t.update(P.inputs, inputSk(input), {
      expr: 'SET attachmentNoticePending = :t',
      cond: 'attribute_exists(pk)',
      values: { ':t': true },
    })
  }

  async readConversation(q: ConversationQuery): Promise<InputCandidate[]> {
    const all = await this.all()
    const before = q.beforeEventId
      ? ((all.find(
          i =>
            i['teamId'] === q.teamId &&
            i['channelId'] === q.channelId &&
            i['eventId'] === q.beforeEventId,
        )?.['id'] as number | undefined) ?? Infinity)
      : Infinity
    return all
      .filter(
        i =>
          i['teamId'] === q.teamId &&
          i['channelId'] === q.channelId &&
          i['threadTs'] === q.threadTs &&
          (!q.excludeRevoked || i['revokedAt'] === undefined) &&
          (!q.deliveredOnly || i['state'] === 'consumed' || i['state'] === 'completed') &&
          (i['id'] as number) < before,
      )
      .sort((a, b) => byEvent(b, a))
      .slice(0, Math.max(0, q.limit))
      .sort(byEvent)
      .map(toCandidate)
  }

  async *readDeliveredHistory(q: DeliveredHistoryQuery): AsyncIterable<InputCandidate> {
    let start: Record<string, unknown> | undefined
    do {
      const page = await this.t.queryPage<{ pk: string; sk: string; inputSk: string; id: number }>(
        historyPartition(q),
        { sort: { before: historySk(q.before) }, newestFirst: true, limit: q.pageSize, start },
      )
      for (const pointer of page.items) {
        if (pointer.id >= q.before.inputId) continue
        const row = await this.t.get(P.inputs, pointer.inputSk)
        if (row?.['id'] !== pointer.id || row['revokedAt'] !== undefined) continue
        if (row['state'] === 'consumed' || row['state'] === 'completed') yield toCandidate(row)
      }
      start = page.next
    } while (start)
  }

  /** Index existing canonical rows during deployment. New registrations already write both items. */
  async backfillHistory(): Promise<void> {
    let start: Record<string, unknown> | undefined
    do {
      const page = await this.t.queryPage(P.inputs, { start })
      for (const row of page.items) {
        await this.t.put(
          historyPointer(toCandidate(row), row['id'] as number),
          'attribute_not_exists(pk)',
        )
      }
      start = page.next
    } while (start)
  }

  async count(): Promise<number> {
    return (await this.all()).length
  }
}
