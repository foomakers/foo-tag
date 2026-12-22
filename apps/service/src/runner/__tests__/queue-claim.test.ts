import { describe, expect, it } from 'vitest'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { claimRun } from '../claim.js'
import { InMemoryRunQueue } from '../queue.js'
import { decodeRequest, encodeRequest, type RunRequest } from '../request.js'

const request = (id = 'req-1'): RunRequest => ({
  id,
  threadTs: '1.1',
  invocation: {
    channelId: 'C1',
    repo: 'o/r',
    skill: 'refine',
    input: 'go',
    grants: { connectors: [], levels: [] },
  },
})

describe('run request', () => {
  it('round-trips', () => {
    expect(decodeRequest(encodeRequest(request()))).toEqual(request())
  })

  it('rejects a malformed body', () => {
    expect(() => decodeRequest('{"id":"x"}')).toThrow('Invalid run request')
    expect(() => decodeRequest('null')).toThrow('Invalid run request')
  })
})

describe('claimRun', () => {
  it('a duplicate request is claimed once', async () => {
    const { integrity } = sqlitePorts(openTestDb())
    const wins = await Promise.all([
      claimRun(integrity, request()),
      claimRun(integrity, request()),
    ])
    expect(wins.filter(Boolean)).toHaveLength(1)
    expect(await claimRun(integrity, request())).toBe(false)
    expect(await claimRun(integrity, request('req-2'))).toBe(true)
  })
})

describe('InMemoryRunQueue', () => {
  it('keeps a received message until deleted, then redelivers', async () => {
    const queue = new InMemoryRunQueue()
    await queue.send(request())
    const [first] = await queue.receive(10, 0)
    expect(await queue.receive(10, 0)).toEqual([])
    queue.redeliver()
    expect(await queue.receive(10, 0)).toHaveLength(1)
    await queue.delete(first?.receipt ?? '')
    queue.redeliver()
    expect(await queue.receive(10, 0)).toEqual([])
  })
})
