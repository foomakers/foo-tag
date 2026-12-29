import { ATOMIC_WRITE_LIMIT, StorageError } from '@learnn/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DynamoInputStore, inputSk } from './collab-inputs.js'
import { collaborationStore } from './collaboration.js'
import { Table, type TxOp } from './client.js'
import { P, pad } from './keys.js'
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

  it.each([60, ATOMIC_WRITE_LIMIT + 1])(
    'claims the oldest of %i large inputs in one transaction under 4 MiB',
    async count => {
      const text = 'x'.repeat(78_000)
      const events = Array.from({ length: count }, (_, i) => ({ ...event(i + 1), text }))
      for (const input of events.toReversed()) await inputs.register(input)

      // Local accepts oversized transactions. Measure the complete items, including
      // existing attributes retained by Update, not just the request expressions.
      const writes: (readonly TxOp[])[] = []
      const table = Object.assign(new Table(test.table.doc, test.table.name), {
        transact: (ops: readonly TxOp[]) => {
          writes.push(ops)
          return test.table.transact(ops)
        },
      })
      const batch = events.slice(0, ATOMIC_WRITE_LIMIT)
      expect(await new DynamoInputStore(table).leaseConversation(conv)).toEqual(batch)
      expect(writes).toHaveLength(1)
      expect(writes[0]).toHaveLength(batch.length)
      const items = await Promise.all(
        writes[0]!.map(op => {
          if ('put' in op) return op.put
          if ('update' in op) return table.get(op.update.pk, op.update.sk)
          throw new Error('expected one claim per input')
        }),
      )
      expect(Buffer.byteLength(JSON.stringify(items))).toBeLessThan(4 * 1024 * 1024)
      expect(await inputs.leaseConversation(conv)).toEqual(events.slice(ATOMIC_WRITE_LIMIT))
      expect(await inputs.recoverLeased()).toBe(count)
    },
    30_000,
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

  it('returns an empty batch when a rival wins and the refusal is lost', async () => {
    await inputs.register(event(1))
    await inputs.register(event(2))
    const table = interceptWrites(test.table, async apply => {
      expect(await inputs.leaseConversation(conv)).toEqual([event(1), event(2)])
      expect(await apply()).toBe(false)
      throw new StorageError('lost refusal', {
        cause: Object.assign(new Error('response lost'), { name: 'TimeoutError' }),
      })
    })
    expect(await new DynamoInputStore(table).leaseConversation(conv)).toEqual([])
    expect(await inputs.recoverLeased()).toBe(2)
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

  it.each(['consume', 'complete', 'process'])(
    'revokes a message delivered during author deletion via %s',
    async change => {
      const first = event(1)
      await inputs.register(first)
      expect(await inputs.lease(first)).toBe(true)
      let delivered = false
      const table = interceptWrites(test.table, async apply => {
        if (!delivered) {
          delivered = true
          if (change === 'process') await inputs.markProcessed(first)
          else {
            expect(await inputs.consumeText(first)).toBe(first.text)
            if (change === 'complete') expect(await inputs.complete(first)).toBe(true)
          }
        }
        return apply()
      })
      const result = await new DynamoInputStore(table).remove({ ...first, userId: first.authorId })
      const query = { ...conv, limit: 10, deliveredOnly: true }
      expect(await inputs.readConversation({ ...query, excludeRevoked: true })).toEqual([])
      expect(await inputs.readConversation(query)).toEqual([first])
      expect(result).toBe('revoked')
    },
  )

  it('does not revoke a delivered replacement after a refused author deletion', async () => {
    const first = event(1)
    const key = { ...first, userId: first.authorId }
    await inputs.register(first)
    const replacement = { ...first, text: 'new registration' }
    const table = interceptWrites(test.table, async apply => {
      expect(await inputs.remove(key)).toBe('removed')
      await inputs.register(replacement)
      await inputs.markProcessed(replacement)
      return apply()
    })
    expect(await new DynamoInputStore(table).remove(key)).toBe('unknown')
    expect(await inputs.readConversation({ ...conv, limit: 1, excludeRevoked: true })).toEqual([
      replacement,
    ])
  })

  it.each(['replace', 'reject', 'process', 'consume', 'drain', 'discard'])(
    'refuses a stale batch after %s and retries only surviving registrations',
    async change => {
      const { pendingInputs } = collaborationStore(test.table)
      const first = event(1)
      const row = await inputs.register(first)
      if (!row.isNew) throw new Error('expected fresh input')
      await pendingInputs.append('job', '', { inputId: row.inputId })
      await inputs.register(event(2))
      let attempts = 0
      const table = interceptWrites(test.table, async apply => {
        if (++attempts > 1) return apply()
        if (change === 'replace') {
          await inputs.remove({ ...first, userId: first.authorId })
          await inputs.register(first)
        } else if (change === 'reject') await inputs.rejectWithRepositoryNotice(first, 'denied')
        else if (change === 'process') await inputs.markProcessed(first)
        else if (change === 'consume') {
          await inputs.lease(first)
          await inputs.consume(first)
        } else
          await pendingInputs.takePending('job', text => (change === 'discard' ? undefined : text))
        const result = await apply()
        expect(result).toBe(false)
        return result
      })
      expect(await new DynamoInputStore(table).leaseConversation(conv)).toEqual([event(2)])
      expect(await inputs.leaseConversation(conv)).toEqual(change === 'replace' ? [first] : [])
    },
  )

  it.each(['lease', 'takeNext'])('cannot claim over a concurrent %s', async change => {
    const { pendingInputs } = collaborationStore(test.table)
    const row = await inputs.register(event(1))
    if (!row.isNew) throw new Error('expected fresh input')
    await pendingInputs.append('job', '', { inputId: row.inputId })
    const table = interceptWrites(test.table, async apply => {
      if (change === 'lease') expect(await inputs.lease(event(1))).toBe(true)
      else expect(await pendingInputs.takeNext(conv)).toEqual(event(1))
      return apply()
    })
    expect(await new DynamoInputStore(table).leaseConversation(conv)).toEqual([])
    expect(await pendingInputs.release(event(1))).toBe(true)
    expect(await inputs.leaseConversation(conv)).toEqual([event(1)])
  })

  it('returns an edit committed between the queue read and the claim', async () => {
    const first = event(1)
    const row = await inputs.register(first)
    if (!row.isNew) throw new Error('expected fresh input')
    await collaborationStore(test.table).pendingInputs.append('job', '', { inputId: row.inputId })
    const table = interceptWrites(test.table, async apply => {
      expect(await inputs.edit({ ...first, userId: first.authorId }, 'edited')).toBe('replaced')
      return apply()
    })
    const next = await collaborationStore(table).pendingInputs.takeNext(conv)
    expect(next).toEqual({ ...first, text: 'edited' })
    expect(await inputs.consumeText(first)).toBe('edited')
  })

  it('does not dispatch a queue head released and leased again before dispatch', async () => {
    const first = event(1)
    const row = await inputs.register(first)
    if (!row.isNew) throw new Error('expected fresh input')
    const { pendingInputs } = collaborationStore(test.table)
    await pendingInputs.append('job', '', { inputId: row.inputId })
    const table = interceptWrites(test.table, async apply => {
      const won = await apply()
      expect(await pendingInputs.release(first)).toBe(true)
      expect(await inputs.lease(first)).toBe(true)
      return won
    })
    expect(await collaborationStore(table).pendingInputs.takeNext(conv)).toBeUndefined()
    expect(await inputs.consumeText(first)).toBe(first.text)
  })

  it.each(['release', 'recover'])(
    'fences stale consumption across %s and re-lease',
    async change => {
      await inputs.register(event(1))
      await inputs.leaseConversation(conv)
      const table = interceptWrites(test.table, async apply => {
        if (change === 'release')
          expect(await collaborationStore(test.table).pendingInputs.release(event(1))).toBe(true)
        else expect(await inputs.recoverLeased()).toBe(1)
        expect(await inputs.leaseConversation(conv)).toEqual([event(1)])
        return apply()
      })
      expect(await new DynamoInputStore(table).consumeText(event(1))).toBeUndefined()
      expect(await inputs.consumeText(event(1))).toBe(event(1).text)
    },
  )

  it('drains all 1,001 standalone messages in FIFO order', async () => {
    const texts = Array.from({ length: 1001 }, (_, i) => `message ${i + 1}`)
    for (let start = 0; start < texts.length; start += ATOMIC_WRITE_LIMIT) {
      const ops = texts.slice(start, start + ATOMIC_WRITE_LIMIT).map((text, i) => {
        const seq = start + i + 1
        return { put: { pk: P.pending, sk: pad(seq), seq, jobId: 'job', text } }
      })
      expect(await test.table.transact(ops)).toBe(true)
    }
    const { pendingInputs } = collaborationStore(test.table)
    const taken = await pendingInputs.takePending('job')
    expect(taken).toHaveLength(texts.length)
    expect(taken).toEqual(texts)
    expect(await pendingInputs.countPending('job')).toBe(0)
  }, 30_000)

  it('keeps unclaimed standalone messages after repeated refusals', async () => {
    const { pendingInputs } = collaborationStore(test.table)
    await pendingInputs.append('job', 'waiting')
    let refusals = 0
    const table = Object.assign(new Table(test.table.doc, test.table.name), {
      transact: async () => {
        expect(++refusals).toBeLessThanOrEqual(50)
        return false
      },
    })
    expect(await collaborationStore(table).pendingInputs.takePending('job')).toEqual([])
    expect(await pendingInputs.takePending('job')).toEqual(['waiting'])
  })

  it('keeps standalone messages appended during the final drain write', async () => {
    const { pendingInputs } = collaborationStore(test.table)
    await pendingInputs.append('job', 'first')
    const table = interceptWrites(test.table, async apply => {
      await pendingInputs.append('job', 'later')
      return apply()
    })
    expect(await collaborationStore(table).pendingInputs.takePending('job')).toEqual(['first'])
    expect(await pendingInputs.takePending('job')).toEqual(['later'])
  })

  it('refuses a queued claim planned before the conversation lease', async () => {
    const row = await inputs.register(event(1))
    if (!row.isNew) throw new Error('expected fresh input')
    await collaborationStore(test.table).pendingInputs.append('job', '', { inputId: row.inputId })
    const table = interceptWrites(test.table, async apply => {
      expect(await inputs.leaseConversation(conv)).toEqual([event(1)])
      return apply()
    })
    expect(await collaborationStore(table).pendingInputs.takePending('job')).toEqual([])
    expect(await inputs.consumeText(event(1))).toBe(event(1).text)
  })

  it('keeps a leased queue head in place and exposes one projected trace per input', async () => {
    const { pendingInputs, reads } = collaborationStore(test.table)
    for (const n of [1, 2]) {
      const row = await inputs.register(event(n))
      if (row.isNew) await pendingInputs.append('job', '', { inputId: row.inputId })
    }
    expect(await inputs.leaseConversation(conv)).toEqual([event(1), event(2)])
    expect(await pendingInputs.release(event(2))).toBe(true)
    expect(await inputs.lease(event(1))).toBe(false)
    expect(await pendingInputs.takeNext(conv)).toBeUndefined()
    expect(await pendingInputs.listPending('job')).toEqual([event(2).text])
    expect(await inputs.count()).toBe(2)
    expect(await inputs.pendingCount(conv.channelId, conv.threadTs)).toBe(2)
    expect(await reads.queueDepth()).toEqual({ available: true, value: 2 })
    expect(await reads.inputTraces()).toEqual({
      available: true,
      value: [
        { ...conv, eventId: 'E1', authorId: 'U1', eventTs: '101.0', state: 'leased' },
        { ...conv, eventId: 'E2', authorId: 'U1', eventTs: '102.0', state: 'pending' },
      ],
    })
    expect(await pendingInputs.takePending('job')).toEqual([event(2).text])
    expect(await inputs.consumeText(event(1), () => false)).toBeUndefined()
    expect(await inputs.consumeText(event(1))).toBe(event(1).text)
    expect(await inputs.recoverLeased()).toBe(0)
    expect(await pendingInputs.release(event(1))).toBe(false)
    expect(await inputs.count()).toBe(2)
    const before = { inputId: 3, eventId: 'E3', eventTs: '103.0' }
    expect(
      await Array.fromAsync(inputs.readDeliveredHistory({ ...conv, before, pageSize: 1 })),
    ).toEqual([event(2), event(1)])
  })

  it('retains legacy inline leases, exclusions and pending rows without a backfill', async () => {
    const { pendingInputs } = collaborationStore(test.table)
    for (const [i, attrs] of [
      { state: 'pending' },
      { state: 'leased' },
      { state: 'leased', leaseToken: 'old' },
      { state: 'leased', revokedAt: 'earlier' },
      { state: 'pending', consumedAt: 'earlier' },
      { state: 'leased' },
    ].entries()) {
      const input = event(i + 1)
      const id = await test.table.nextSeq('inputs')
      await test.table.put({ ...input, pk: P.inputs, sk: inputSk(input), id, ...attrs })
    }
    expect(await inputs.leaseConversation(conv)).toEqual([event(1)])
    expect(await inputs.consumeText(event(2))).toBe(event(2).text)
    expect(await pendingInputs.release(event(6))).toBe(true)
    expect(await inputs.recoverLeased()).toBe(2)
    expect(await inputs.recoverLeased()).toBe(0)
    expect(await inputs.leaseConversation(conv)).toEqual([event(1), event(3), event(6)])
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
