import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DynamoInputStore, inputSk } from './collab-inputs.js'
import { collaborationStore } from './collaboration.js'
import { Table } from './client.js'
import { P, pad } from './keys.js'
import { openTestTable, testEndpoint, type TestTable } from './test-utils.js'
import { rollbackInputClaims } from './rollback-input-claims.js'

const conv = { teamId: 'T', channelId: 'C', threadTs: '100.0' }
const input = (n: number, text = `text ${n}`) => ({
  ...conv,
  eventId: `E${n}`,
  eventTs: `${100 + n}.0`,
  messageTs: `${100 + n}.0`,
  authorId: 'U',
  text,
})
const confirmed = { writersDrained: true, apply: true }
const ordered = <T extends { pk: string; sk: string }>(rows: T[]) =>
  rows.sort((a, b) => a.pk.localeCompare(b.pk) || a.sk.localeCompare(b.sk))
const marker = (row: { pk: string; sk: string }) => row.pk === P.inputs && /^L\d+$/.test(row.sk)

describe.skipIf(!testEndpoint())('coordinated input claim rollback', () => {
  let fixture: TestTable
  let inputs: DynamoInputStore
  beforeEach(async () => {
    fixture = await openTestTable()
    inputs = new DynamoInputStore(fixture.table)
  })
  afterEach(async () => fixture?.drop())

  it('preserves all canonical, queue and history records including a full-size batch', async () => {
    const events = Array.from({ length: 100 }, (_, i) => input(i + 1, 'x'.repeat(78_000)))
    for (const event of events) await inputs.register(event)
    expect(await inputs.leaseConversation(conv)).toEqual(events)
    expect(await inputs.consumeText(events[0]!)).toBe(events[0]!.text)
    expect(await inputs.complete(events[0]!)).toBe(true)
    expect(await inputs.remove({ ...conv, userId: 'U', messageTs: events[0]!.messageTs })).toBe(
      'revoked',
    )
    expect(await inputs.recoverLeased()).toBe(99)
    const deleted = input(101)
    await inputs.register(deleted)
    expect(await inputs.remove({ ...conv, userId: 'U', messageTs: deleted.messageTs })).toBe(
      'removed',
    )
    await inputs.register(input(102))
    const { pendingInputs } = collaborationStore(fixture.table)
    await pendingInputs.append('job', 'standalone')
    const before = ordered(await fixture.scan())
    const authoritative = before.filter(row => !marker(row))
    expect(
      await rollbackInputClaims(fixture.table, { writersDrained: true, apply: false }),
    ).toEqual({ markers: 101, removed: 0 })
    expect(ordered(await fixture.scan())).toEqual(before)
    expect(await rollbackInputClaims(fixture.table, confirmed)).toEqual({
      markers: 101,
      removed: 101,
    })
    expect(ordered(await fixture.scan())).toEqual(authoritative)
    expect(await rollbackInputClaims(fixture.table, confirmed)).toEqual({ markers: 0, removed: 0 })
    // The legacy adapter reads this whole partition and claims the canonical state only.
    const legacy = await fixture.table.query(P.inputs)
    expect(legacy).toHaveLength(101)
    expect(legacy.filter(row => row['state'] === 'pending')).toHaveLength(100)
    expect(
      await fixture.table.update(P.inputs, inputSk(events[1]!), {
        expr: 'SET #s = :l',
        cond: '#s = :p AND attribute_not_exists(revokedAt) AND attribute_not_exists(consumedAt)',
        names: { '#s': 'state' },
        values: { ':p': 'pending', ':l': 'leased' },
      }),
    ).toMatchObject({ text: events[1]!.text, state: 'leased' })
  }, 30_000)

  it('refuses without drain attestation or when an active claim, inline lease or unresolved consumption exists', async () => {
    await inputs.register(input(1))
    await inputs.lease(input(1))
    const before = ordered(await fixture.scan())
    await expect(
      rollbackInputClaims(fixture.table, { writersDrained: false, apply: true }),
    ).rejects.toThrow(/drain/i)
    await expect(rollbackInputClaims(fixture.table, confirmed)).rejects.toThrow(/active/i)
    expect(ordered(await fixture.scan())).toEqual(before)
    await inputs.consume(input(1))
    await expect(rollbackInputClaims(fixture.table, confirmed)).rejects.toThrow(/consum/i)
    await inputs.complete(input(1))
    await inputs.register(input(2))
    await fixture.table.update(P.inputs, inputSk(input(2)), {
      expr: 'SET #s = :l',
      names: { '#s': 'state' },
      values: { ':l': 'leased' },
    })
    const inline = ordered(await fixture.scan())
    await expect(rollbackInputClaims(fixture.table, confirmed)).rejects.toThrow(/lease/i)
    expect(ordered(await fixture.scan())).toEqual(inline)
  })

  it('refuses malformed and ambiguous markers before removing any valid markers', async () => {
    await inputs.register(input(1))
    await inputs.markProcessed(input(1))
    await inputs.register(input(2))
    await fixture.table.put({ pk: P.inputs, sk: `L${pad(2)}`, state: 'closed' })
    const ambiguous = ordered(await fixture.scan())
    await expect(rollbackInputClaims(fixture.table, confirmed)).rejects.toThrow(/ambiguous/i)
    expect(ordered(await fixture.scan())).toEqual(ambiguous)
    await fixture.table.delete(P.inputs, `L${pad(2)}`)
    await fixture.table.put({ pk: P.inputs, sk: 'Lnot-a-claim', state: 'closed' })
    const malformed = ordered(await fixture.scan())
    await expect(rollbackInputClaims(fixture.table, confirmed)).rejects.toThrow(/malformed/i)
    expect(ordered(await fixture.scan())).toEqual(malformed)
    await fixture.table.delete(P.inputs, 'Lnot-a-claim')
    await fixture.table.delete(P.inputIndex, pad(2))
    const missingIndex = ordered(await fixture.scan())
    await expect(rollbackInputClaims(fixture.table, confirmed)).rejects.toThrow(/index/i)
    expect(ordered(await fixture.scan())).toEqual(missingIndex)
    await fixture.table.put({ pk: P.inputIndex, sk: pad(2), inputSk: inputSk(input(2)) })
    await fixture.table.update(P.inputs, inputSk(input(2)), {
      expr: 'SET handled = :yes',
      values: { ':yes': true },
    })
    const impossible = ordered(await fixture.scan())
    await expect(rollbackInputClaims(fixture.table, confirmed)).rejects.toThrow(/delivery state/i)
    expect(ordered(await fixture.scan())).toEqual(impossible)
  })

  it.each([
    ['eventTs', undefined],
    ['eventTs', 123],
    ['handled', undefined],
    ['handled', 'false'],
  ] as const)('refuses malformed legacy %s (%s) without removing markers', async (field, value) => {
    await inputs.register(input(1))
    await inputs.lease(input(1))
    await inputs.recoverLeased()
    const row = (await fixture.table.get(P.inputs, inputSk(input(1))))!
    if (value === undefined) delete row[field]
    else row[field] = value
    await fixture.table.put(row)
    const before = ordered(await fixture.scan())
    await expect(rollbackInputClaims(fixture.table, confirmed)).rejects.toThrow(
      /malformed canonical/i,
    )
    expect(ordered(await fixture.scan())).toEqual(before)
  })

  it('accepts a valid empty event timestamp in legacy canonical state', async () => {
    const event = { ...input(1), eventTs: '' }
    await inputs.register(event)
    await inputs.markProcessed(event)
    expect(await rollbackInputClaims(fixture.table, confirmed)).toEqual({ markers: 1, removed: 1 })
    expect(await fixture.table.get(P.inputs, inputSk(event))).toMatchObject({
      eventTs: '',
      handled: true,
    })
  })

  it('refuses a changed marker at write time and can resume after an interrupted cleanup', async () => {
    for (let n = 1; n <= 2; n++) {
      await inputs.register(input(n))
      await inputs.markProcessed(input(n))
    }
    let writes = 0
    const interrupted = Object.assign(new Table(fixture.table.doc, fixture.table.name), {
      transact: async (...args: Parameters<Table['transact']>) => {
        if (++writes === 2) throw new Error('interrupted')
        return fixture.table.transact(...args)
      },
    })
    await expect(rollbackInputClaims(interrupted, confirmed)).rejects.toThrow('interrupted')
    expect((await fixture.table.query(P.inputs)).filter(marker)).toHaveLength(1)
    const changed = Object.assign(new Table(fixture.table.doc, fixture.table.name), {
      transact: async (...args: Parameters<Table['transact']>) => {
        await fixture.table.put({
          pk: P.inputs,
          sk: `L${pad(2)}`,
          state: 'claim',
          leaseToken: 'other',
        })
        return fixture.table.transact(...args)
      },
    })
    await expect(rollbackInputClaims(changed, confirmed)).rejects.toThrow(/changed/i)
    expect(await fixture.table.get(P.inputs, `L${pad(2)}`)).toMatchObject({ state: 'claim' })
    await fixture.table.put({ pk: P.inputs, sk: `L${pad(2)}`, state: 'closed' })
    expect(await rollbackInputClaims(fixture.table, confirmed)).toEqual({ markers: 1, removed: 1 })
  })
})
