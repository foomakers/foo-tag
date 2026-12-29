import { describe, expect, it } from 'vitest'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { claimRun } from '../claim.js'
import { sqsRunQueue } from '../../lambda/runner-aws.js'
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

const withNetwork = (network: unknown) => {
  const snapshot = {
    ...{ environmentId: 'e1', agent: 'pi', provider: 'anthropic', model: 'claude-x' },
    ...{ setupScript: '', variables: [], network },
  }
  return { ...request(), snapshot } as RunRequest
}

describe('run request', () => {
  it('round-trips', () => {
    expect(decodeRequest(encodeRequest(request()))).toEqual(request())
  })

  it('rejects a malformed body', () => {
    expect(() => decodeRequest('{"id":"x"}')).toThrow('Invalid run request')
    expect(() => decodeRequest('null')).toThrow('Invalid run request')
  })

  it.each([undefined, { level: 'none' }, { level: 'allowlist', domains: ['github.com'] }])(
    'keeps the network rules %j',
    network => {
      const sent = withNetwork(network)
      expect(decodeRequest(encodeRequest(sent))).toEqual(sent)
    },
  )

  it.each([
    null,
    {},
    { level: 'allowlist', domains: ['10.0.0.1'] },
    { level: 'none', domains: ['github.com'] },
  ])('rejects the network rules %j', network => {
    expect(() => decodeRequest(encodeRequest(withNetwork(network)))).toThrow('Invalid run request')
  })
})

describe('claimRun', () => {
  it('a duplicate request is claimed once', async () => {
    const { integrity } = sqlitePorts(openTestDb())
    const wins = await Promise.all([claimRun(integrity, request()), claimRun(integrity, request())])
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

describe('sqsRunQueue', () => {
  it('skips and deletes an undecodable body, keeps the valid ones', async () => {
    const sent: unknown[] = []
    const client = {
      send: async (cmd: { constructor: { name: string }; input: unknown }) => {
        sent.push(cmd)
        if (cmd.constructor.name === 'ReceiveMessageCommand')
          return {
            Messages: [
              { Body: 'not json', ReceiptHandle: 'bad' },
              { Body: encodeRequest(request('ok')), ReceiptHandle: 'good' },
            ],
          }
        return {}
      },
    }
    const got = await sqsRunQueue('u', client as never).receive(10, 0)
    expect(got.map(g => g.receipt)).toEqual(['good'])
    expect(
      sent.some(c => (c as { input: { ReceiptHandle?: string } }).input.ReceiptHandle === 'bad'),
    ).toBe(true)
  })
})
