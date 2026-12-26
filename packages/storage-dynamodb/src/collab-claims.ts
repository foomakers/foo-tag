import { randomUUID } from 'node:crypto'
import type { Item, Table, TxOp } from './client.js'
import { P, pad } from './keys.js'

// Canonical keys contain two '#'. A claim belongs to one registration, even
// if the same event is removed and registered again under the same input key.
const claimKey = (row: Item) => ({ pk: P.inputs, sk: `L${pad(row['id'] as number)}` })
export const isInput = (i: Item): boolean =>
  i['state'] !== 'claim' && i['state'] !== 'released' && i['state'] !== 'closed'

export type InputRow = Item & { claim?: Item }

function join(row: Item, claim?: Item): InputRow {
  return row['state'] === 'pending' && claim ? { ...row, claim } : row
}

export function withClaims(items: Item[]): InputRow[] {
  const claims = new Map(items.filter(i => !isInput(i)).map(i => [i.sk, i]))
  return items.filter(isInput).map(i => join(i, claims.get(claimKey(i).sk)))
}

export async function getInput(t: Table, sk: string): Promise<InputRow | undefined> {
  const row = await t.get(P.inputs, sk)
  if (row?.['state'] !== 'pending') return row
  return join(row, await t.get(P.inputs, claimKey(row).sk))
}

const live = (row: Item) => row['revokedAt'] === undefined && row['consumedAt'] === undefined

export const isPendingInput = (row: InputRow): boolean =>
  live(row) && row['state'] === 'pending' && (!row.claim || row.claim['state'] === 'released')

export const isLeasedInput = (row: InputRow): boolean =>
  live(row) && (row['state'] === 'leased' || row.claim?.['state'] === 'claim')

// Absence is the initial pending state, including for pre-marker inputs.
const ready = (row: InputRow) =>
  row.claim
    ? { cond: 'claimVersion = :seen', values: { ':seen': row.claim['claimVersion'] } }
    : { cond: 'attribute_not_exists(pk)' }

const held = (claim: Item) => ({
  cond: 'leaseToken = :token',
  values: { ':token': claim['leaseToken'] },
})

export function claimLease(row: InputRow, leaseToken: string) {
  return {
    put: {
      ...claimKey(row),
      state: 'claim',
      leaseToken,
      // The trace projection already sees these fields. Together they fit
      // in the canonical sort key, regardless of text or other payload size.
      teamId: row['teamId'],
      channelId: row['channelId'],
      eventId: row['eventId'],
    },
    ...ready(row),
  }
}

export async function leaseOne(
  t: Table,
  row: InputRow | undefined,
  token = randomUUID(),
): Promise<boolean> {
  if (!row || !isPendingInput(row)) return false
  const op = claimLease(row, token)
  return t.put(op.put, op.cond, undefined, op.values)
}

// Never delete the marker on a terminal transition. An old conditional Put
// would otherwise see an absent item and resurrect a removed registration.
export function closeClaim(row: InputRow, from: 'pending' | 'leased' | 'either'): TxOp {
  const put = { ...claimKey(row), state: 'closed' }
  if (from === 'pending') return { put, ...ready(row) }
  if (from === 'leased' && row.claim) return { put, ...held(row.claim) }
  return { put }
}

export async function releaseLease(t: Table, row: InputRow): Promise<boolean> {
  if (!isLeasedInput(row)) return false
  if (row.claim) {
    const { cond, values } = held(row.claim)
    const put = { ...claimKey(row), state: 'released', claimVersion: row.claim['leaseToken'] }
    return t.put(put, cond, undefined, values)
  }
  // Older leases are inline, with or without a token.
  const done = await t.update(row.pk, row.sk, {
    expr: 'SET #s = :p REMOVE leaseToken',
    cond: '#s = :l AND id = :id AND attribute_not_exists(revokedAt) AND attribute_not_exists(consumedAt)',
    names: { '#s': 'state' },
    values: { ':p': 'pending', ':l': 'leased', ':id': row['id'] },
  })
  return done !== undefined
}
