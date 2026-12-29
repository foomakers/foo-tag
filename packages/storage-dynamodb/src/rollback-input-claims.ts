import { isDeepStrictEqual } from 'node:util'
import type { Item, Table, TxOp } from './client.js'
import { inputSk } from './collab-inputs.js'
import { P, pad } from './keys.js'

interface Marker {
  row: Item
  id: number
  state: 'released' | 'closed'
}

const isId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id > 0
const live = (row: Item): boolean =>
  row['revokedAt'] === undefined && row['consumedAt'] === undefined

function readMarker(row: Item): Marker {
  const id = Number(row.sk.slice(1))
  if (!isId(id) || row.sk !== `L${pad(id)}`) throw new Error('Malformed input claim marker key')
  if (row['state'] === 'claim') throw new Error('Active input claim; rollback refused')
  const state = row['state']
  if (state === 'closed' && Object.keys(row).length === 3) return { row, id, state }
  if (
    state === 'released' &&
    typeof row['claimVersion'] === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      row['claimVersion'],
    ) &&
    Object.keys(row).length === 4
  )
    return { row, id, state }
  throw new Error('Malformed input claim marker; rollback refused')
}

function canonicalId(row: Item): number {
  const id = row['id']
  if (
    !isId(id) ||
    !['teamId', 'channelId', 'eventId', 'threadTs'].every(
      k => typeof row[k] === 'string' && row[k] !== '',
    ) ||
    row.sk !== inputSk(row) ||
    typeof row['text'] !== 'string' ||
    typeof row['eventTs'] !== 'string' ||
    typeof row['handled'] !== 'boolean' ||
    !['pending', 'leased', 'consumed', 'completed'].includes(String(row['state']))
  )
    throw new Error('Malformed canonical input; rollback refused')
  return id
}

function assertSettled(row: Item) {
  if (row['state'] === 'leased' && live(row))
    throw new Error('Active inline lease; rollback refused')
  if (row['state'] === 'consumed') throw new Error('Unresolved consumed input; rollback refused')
  if (
    (row['state'] === 'pending' && (row['handled'] === true || row['consumedAt'] !== undefined)) ||
    (row['state'] === 'completed' && row['handled'] !== true)
  )
    throw new Error('Ambiguous canonical delivery state; rollback refused')
}

async function assertMarker(t: Table, marker: Marker, row?: Item) {
  if (marker.state === 'released') {
    if (!row || row['state'] !== 'pending' || !live(row))
      throw new Error('Ambiguous released claim; rollback refused')
  } else if (row ? row['state'] !== 'completed' : await t.get(P.inputIndex, pad(marker.id))) {
    throw new Error('Ambiguous closed claim; rollback refused')
  }
}

async function inspect(t: Table) {
  const canonical = new Map<number, Item>()
  const markers: Marker[] = []
  for (const row of await t.query(P.inputs)) {
    if (!row.sk.includes('#')) {
      markers.push(readMarker(row))
      continue
    }
    const id = canonicalId(row)
    if (canonical.has(id)) throw new Error('Ambiguous canonical input ID; rollback refused')
    assertSettled(row)
    const index = await t.get(P.inputIndex, pad(id))
    if (index?.['inputSk'] !== row.sk)
      throw new Error('Ambiguous canonical input index; rollback refused')
    canonical.set(id, row)
  }
  for (const marker of markers) await assertMarker(t, marker, canonical.get(marker.id))
  return { canonical, markers }
}

function guardedRemoval(marker: Marker, canonical?: Item): TxOp[] {
  const { row, state } = marker
  const del: TxOp = {
    del: { pk: row.pk, sk: row.sk },
    cond:
      '#s = :state AND attribute_not_exists(leaseToken)' +
      (state === 'released'
        ? ' AND claimVersion = :version'
        : ' AND attribute_not_exists(claimVersion)'),
    names: { '#s': 'state' },
    values: {
      ':state': state,
      ...(state === 'released' ? { ':version': row['claimVersion'] } : {}),
    },
  }
  const guard: TxOp = canonical
    ? {
        check: { pk: canonical.pk, sk: canonical.sk },
        cond:
          'id = :id AND #s = :state' +
          (state === 'released'
            ? ' AND attribute_not_exists(revokedAt) AND attribute_not_exists(consumedAt)'
            : ''),
        names: { '#s': 'state' },
        values: { ':id': marker.id, ':state': canonical['state'] },
      }
    : {
        check: { pk: P.inputIndex, sk: pad(marker.id) },
        cond: 'attribute_not_exists(pk)',
      }
  return [del, guard]
}

/** Maintenance-only: the operator must stop and drain all writers before inspection and keep them stopped until verified rollback. */
export async function rollbackInputClaims(
  table: Table,
  options: { writersDrained: boolean; apply: boolean },
): Promise<{ markers: number; removed: number }> {
  if (!options.writersDrained)
    throw new Error('All writers must be stopped and drained before rollback')
  const before = await inspect(table)
  const markers = before.markers.length
  if (!options.apply) return { markers, removed: 0 }
  // Each transaction guards just one marker and its canonical registration; even a maximum-size input fits.
  for (const marker of before.markers) {
    if (!(await table.transact(guardedRemoval(marker, before.canonical.get(marker.id))))) {
      throw new Error(
        'Input or marker changed during rollback; keep writers stopped and re-inspect',
      )
    }
  }
  const after = await inspect(table)
  if (after.markers.length !== 0 || !isDeepStrictEqual(before.canonical, after.canonical)) {
    throw new Error(
      'Canonical inputs or claims changed during rollback; keep writers stopped and re-inspect',
    )
  }
  return { markers, removed: markers }
}
