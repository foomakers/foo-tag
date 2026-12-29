import { expect, it } from 'vitest'
import { handoffBuild } from '../handoff.js'
import { InMemoryRunQueue } from '../queue.js'
import { decodeRequest, encodeRequest } from '../request.js'

const request = { id: 'attempt', build: 'claude-code' } as const

it('accepts just the build identifier and install attempt on the runner queue', () => {
  expect(decodeRequest(encodeRequest(request))).toEqual(request)
})

it.each([
  { id: '' },
  { build: 'pi' },
  { build: 'custom' },
  { command: 'custom' },
  { image: 'custom' },
  { key: 'sensitive' },
  { dockerfile: 'custom' },
  { threadTs: '1.1', conversation: { channelId: 'c', repo: 'a/b', prompt: 'p' } },
])('drops a malformed or mixed build payload %o', fields => {
  expect(() => decodeRequest(JSON.stringify({ ...request, ...fields }))).toThrow(
    'Invalid run request',
  )
})

it('starts EC2 and queues only the attempt and agent, leaving the build to the runner', async () => {
  const queue = new InMemoryRunQueue()
  const starts: number[] = []
  const starter = { start: async () => void starts.push(queue.size) }
  await handoffBuild({ queue, starter })(request.id)
  expect(starts).toEqual([0])
  expect((await queue.receive(2, 0)).map(m => m.request)).toEqual([request])
})

it.each(['start', 'send'])(
  'reports a failed %s to the installer without leaving work queued',
  async failure => {
    const queue = new InMemoryRunQueue()
    const fail = async () => {
      throw new Error('transport')
    }
    if (failure === 'send') queue.send = fail
    const starter = { start: failure === 'start' ? fail : async () => {} }
    await expect(handoffBuild({ queue, starter })(request.id)).rejects.toThrow()
    expect(queue.size).toBe(0)
  },
)
