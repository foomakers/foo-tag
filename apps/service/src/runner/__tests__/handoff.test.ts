import { describe, expect, it } from 'vitest'
import { ec2Starter, handoffExecutor } from '../handoff.js'
import { InMemoryDrainMarker } from '../drain.js'
import { InMemoryRunQueue } from '../queue.js'

const invocation = {
  channelId: 'C1',
  repo: 'o/r',
  skill: 'refine',
  input: 'stale',
  grants: { connectors: [], levels: [] },
}

function setup(start: () => Promise<void> = async () => {}) {
  const queue = new InMemoryRunQueue()
  const calls: string[] = []
  const executor = handoffExecutor({
    queue,
    starter: {
      start: async () => {
        calls.push('start')
        await start()
      },
    },
    newId: () => 'id-1',
  })
  return { queue, calls, executor }
}

describe('handoff executor', () => {
  it('queues one request, starts the instance once, runs nothing', async () => {
    const { queue, calls, executor } = setup()
    let started = 0
    const result = await executor.run(
      { ...invocation, consumeInput: async () => 'fresh' },
      { threadTs: '1.1', channelId: 'C1', repo: 'o/r' },
      async () => void started++,
    )
    expect(result).toEqual({ status: 'stopped', output: '' })
    expect(calls).toEqual(['start'])
    expect(started).toBe(1)
    const [got] = await queue.receive(10, 0)
    expect(got?.request).toMatchObject({ id: 'id-1', threadTs: '1.1' })
    expect(got?.request.invocation.input).toBe('fresh')
    expect(got?.request.invocation).not.toHaveProperty('consumeInput')
  })

  it('a withdrawn input starts and queues nothing', async () => {
    const { queue, calls, executor } = setup()
    const result = await executor.run(
      { ...invocation, consumeInput: async () => false },
      { threadTs: '1.1' },
    )
    expect(result.status).toBe('stopped')
    expect(calls).toEqual([])
    expect(queue.size).toBe(0)
  })

  it('a failed start fails the run and queues nothing', async () => {
    const { queue, executor } = setup(async () => {
      throw new Error('boom')
    })
    const result = await executor.run(invocation, { threadTs: '1.1' })
    expect(result).toEqual({ status: 'failed', output: '', reason: 'open_failed' })
    expect(queue.size).toBe(0)
  })
})

describe('ec2Starter', () => {
  const stopping = () => Object.assign(new Error('stopping'), { name: 'IncorrectInstanceState' })

  it('retries while the instance is stopping, then starts it', async () => {
    let n = 0
    const client = {
      send: async () => {
        if (n++ < 2) throw stopping()
      },
    }
    await ec2Starter('i-1', client as never, async () => {}).start()
    expect(n).toBe(3)
  })

  it('throws when the instance never becomes startable', async () => {
    const client = {
      send: async () => {
        throw stopping()
      },
    }
    await expect(ec2Starter('i-1', client as never, async () => {}).start()).rejects.toThrow()
  })

  it('waits for stopped, then starts, when running but draining', async () => {
    const marker = new InMemoryDrainMarker()
    await marker.set()
    const states = ['running', 'stopping', 'stopped']
    const sent: string[] = []
    const client = {
      send: async (cmd: { constructor: { name: string } }) => {
        sent.push(cmd.constructor.name)
        if (cmd.constructor.name === 'DescribeInstancesCommand')
          return { Reservations: [{ Instances: [{ State: { Name: states.shift() } }] }] }
      },
    }
    await ec2Starter('i-1', client as never, async () => {}, marker).start()
    expect(sent.at(-1)).toBe('StartInstancesCommand')
    expect(sent.filter(n => n === 'StartInstancesCommand')).toHaveLength(1)
    expect(states).toEqual([])
  })

  it('starts at once when not draining', async () => {
    const sent: string[] = []
    const client = { send: async (cmd: object) => void sent.push(cmd.constructor.name) }
    await ec2Starter('i-1', client as never, async () => {}, new InMemoryDrainMarker()).start()
    expect(sent).toEqual(['StartInstancesCommand'])
  })
})
