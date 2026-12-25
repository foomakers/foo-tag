import { ATOMIC_WRITE_LIMIT, StorageError } from '@learnn/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DynamoInputStore } from './collab-inputs.js'
import { Table } from './client.js'
import { P } from './keys.js'
import { interceptWrites, openTestTable, testEndpoint, type TestTable } from './test-utils.js'

const conv = { teamId: 'T1', channelId: 'C1', threadTs: '100.0' }
const event = (n: number) => ({
  ...conv,
  eventId: `E${n}`,
  eventTs: `${100 + n}.0`,
  messageTs: `${100 + n}.0`,
  text: `text ${n}`,
  authorId: 'U1',
})

describe.skipIf(!testEndpoint())('DynamoDB conversation leasing', () => {
  let test: TestTable
  let inputs: DynamoInputStore

  beforeEach(async () => {
    test = await openTestTable()
    inputs = new DynamoInputStore(test.table)
  })
  afterEach(async () => test?.drop())

  it('gives the entire batch to one caller when both read before either writes', async () => {
    for (const n of [3, 1, 2]) await inputs.register(event(n))
    const read = Promise.withResolvers<void>()
    const written = Promise.withResolvers<void>()
    const secondTable = Object.assign(new Table(test.table.doc, test.table.name), {
      query: async (...args: Parameters<Table['query']>) => {
        const rows = await test.table.query(...args)
        read.resolve()
        await written.promise
        return rows
      },
    })
    const second = new DynamoInputStore(secondTable).leaseConversation(conv)
    const firstTable = interceptWrites(test.table, async apply => {
      await read.promise
      const result = await apply().finally(written.resolve)
      await second
      return result
    })
    const first = await new DynamoInputStore(firstTable).leaseConversation(conv)
    expect(first).toEqual([event(1), event(2), event(3)])
    expect(await second).toEqual([])
  })

  it.each([ATOMIC_WRITE_LIMIT, ATOMIC_WRITE_LIMIT + 1])(
    'leases the oldest batch in one write with %i pending inputs',
    async count => {
      for (let n = count; n > 0; n--) await inputs.register(event(n))
      let writes = 0
      const leasing = new DynamoInputStore(
        interceptWrites(test.table, async apply => {
          writes++
          return apply()
        }),
      )
      expect((await leasing.leaseConversation(conv)).map(i => i.eventId)).toEqual(
        Array.from({ length: ATOMIC_WRITE_LIMIT }, (_, n) => event(n + 1).eventId),
      )
      expect(writes).toBe(1)
      expect((await leasing.leaseConversation(conv)).map(i => i.eventId)).toEqual(
        count > ATOMIC_WRITE_LIMIT ? [event(count).eventId] : [],
      )
      expect(writes).toBe(count > ATOMIC_WRITE_LIMIT ? 2 : 1)
    },
  )

  it('returns the applied batch when a lost response leads to a refused replay', async () => {
    for (const n of [1, 2, 3]) await inputs.register(event(n))
    let replayed = false
    const table = interceptWrites(test.table, async apply => {
      const result = await apply()
      if (replayed) return result
      replayed = true
      const replay = await apply()
      expect(replay ?? false).toBe(false)
      return replay
    })
    expect(await new DynamoInputStore(table).leaseConversation(conv)).toEqual([
      event(1),
      event(2),
      event(3),
    ])
    expect(await inputs.recoverLeased()).toBe(3)
  })

  it.each([true, false])('reconciles a terminal SDK timeout (committed: %s)', async committed => {
    await inputs.register(event(1))
    await inputs.register(event(2))
    const timeout = Object.assign(new Error('response lost'), { name: 'TimeoutError' })
    test.table.doc.middlewareStack.add(
      next => async args => {
        if (!('TransactItems' in args.input)) return next(args)
        if (committed) await next(args)
        throw timeout
      },
      { step: 'initialize' },
    )

    const lease = inputs.leaseConversation(conv)
    if (committed) {
      expect(await lease).toEqual([event(1), event(2)])
    } else {
      await expect(lease).rejects.toMatchObject({ name: 'StorageError', cause: timeout })
    }
  })

  it('drops an input revoked after the read and leaves a newly registered input pending', async () => {
    await inputs.register(event(2))
    await inputs.register(event(3))
    let changed = false
    const table = interceptWrites(test.table, async apply => {
      if (!changed) {
        changed = true
        await inputs.remove({ ...conv, messageTs: event(2).messageTs, userId: 'U1' })
        await inputs.register(event(1))
      }
      return apply()
    })
    expect(await new DynamoInputStore(table).leaseConversation(conv)).toEqual([event(3)])
    expect(await inputs.leaseConversation(conv)).toEqual([event(1)])
  })

  it.each(['leased', 'removed'] as const)(
    'reconciles a validation failure when a competing input was %s',
    async change => {
      await inputs.register(event(1))
      await inputs.register(event(2))
      let first = true
      const table = interceptWrites(test.table, async apply => {
        if (!first) return apply()
        first = false
        if (change === 'leased') await inputs.leaseConversation(conv)
        else await inputs.remove({ ...conv, messageTs: event(1).messageTs, userId: 'U1' })
        throw new StorageError('condition failure exceeded response limit', {
          cause: Object.assign(new Error('condition failure exceeded response limit'), {
            name: 'ValidationException',
          }),
        })
      })
      expect(await new DynamoInputStore(table).leaseConversation(conv)).toEqual(
        change === 'leased' ? [] : [event(2)],
      )
    },
  )

  it('propagates a validation failure when the original batch is unchanged', async () => {
    await inputs.register(event(1))
    const error = new StorageError('invalid request', {
      cause: Object.assign(new Error('invalid request'), { name: 'ValidationException' }),
    })
    const table = interceptWrites(test.table, async () => {
      throw error
    })
    await expect(new DynamoInputStore(table).leaseConversation(conv)).rejects.toBe(error)
  })

  it('leaves inputs committed between query pages pending', async () => {
    await inputs.register(event(1))
    await inputs.register(event(2))
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const writer = interceptWrites(test.table, async apply => {
      ready.resolve()
      await release.promise
      return apply()
    })
    const registering = new DynamoInputStore(writer).register(event(3))
    await Promise.race([ready.promise, registering])

    const reader = Object.assign(new Table(test.table.doc, test.table.name), {
      queryPage: async (pk: string, opts: Parameters<Table['queryPage']>[1]) => {
        const page = await test.table.queryPage(pk, { ...opts, limit: opts.start ? undefined : 1 })
        if (pk === P.inputs && !opts.start) {
          expect(page.next).toBeDefined()
          await inputs.register(event(4))
          release.resolve()
          await registering
        }
        return page
      },
    })

    const leased = await new DynamoInputStore(reader).leaseConversation(conv).finally(async () => {
      release.resolve()
      await registering
    })
    expect(leased).toEqual([event(1), event(2)])
    expect(await inputs.leaseConversation(conv)).toEqual([event(3), event(4)])
  })

  it('exhausts bounded conflict retries without leasing any input', async () => {
    await inputs.register(event(1))
    await inputs.register(event(2))
    let attempts = 0
    const table = interceptWrites(test.table, async () => {
      attempts++
      throw new StorageError('forced transaction conflict', { transient: true })
    })
    await expect(new DynamoInputStore(table).leaseConversation(conv)).rejects.toMatchObject({
      name: 'StorageError',
      transient: true,
    })
    expect(attempts).toBeGreaterThan(1)
    expect(attempts).toBeLessThanOrEqual(5)
    expect(await inputs.recoverLeased()).toBe(0)
    expect(await inputs.leaseConversation(conv)).toEqual([event(1), event(2)])
  })
})
