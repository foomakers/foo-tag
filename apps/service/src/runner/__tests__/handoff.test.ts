import { describe, expect, it } from 'vitest'
import { ec2Starter } from '../../lambda/runner-aws.js'
import { handoffConversation, handoffExecutor } from '../handoff.js'
import { decodeRequest, encodeRequest } from '../request.js'
import { InMemoryDrainMarker } from '../drain.js'
import { InMemoryRunQueue } from '../queue.js'
import { openSqliteStorage } from '@learnn/storage-sqlite'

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
  const { session } = openSqliteStorage().ports
  const deps = {
    queue,
    starter: {
      start: async () => {
        calls.push('start')
        await start()
      },
    },
    newId: () => 'id-1',
    runs: session,
  }
  return { queue, calls, executor: handoffExecutor(deps), session, deps }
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

describe('the environment of a handed run', () => {
  const snapshot = {
    environmentId: 'e1',
    agent: 'pi',
    provider: 'openai',
    model: 'gpt-x',
    effort: 'high',
    setupScript: 'pnpm install',
    variables: [{ name: 'NODE_ENV', value: 'test' }],
  } as const
  const thread = { teamId: 'T1', channelId: 'C1', threadTs: '1.1' }
  const conversation = { thread, repo: 'o/r', prompt: 'fix it', userId: 'U1', snapshot }

  it('travels with a skill request', async () => {
    const { queue, executor } = setup()
    const start = { ok: true, provider: 'docker-pi', snapshot } as const
    await executor.run({ ...invocation, start }, { ...thread })
    const [got] = await queue.receive(10, 0)
    expect(got?.request).toMatchObject({ snapshot, invocation: { skill: 'refine' } })
    expect(got?.request.invocation).not.toHaveProperty('start')
    expect(decodeRequest(encodeRequest(got!.request))).toEqual(got?.request)
  })

  it('travels with a conversation request, shown as queued', async () => {
    const { deps, queue, calls, session } = setup()
    expect(await handoffConversation(deps)(conversation)).toBe(true)
    expect(calls).toEqual(['start'])
    const [got] = await queue.receive(10, 0)
    const request = {
      ...{ id: 'id-1', teamId: 'T1', threadTs: '1.1', snapshot },
      conversation: { channelId: 'C1', repo: 'o/r', prompt: 'fix it', userId: 'U1' },
    }
    expect(got?.request).toEqual(request)
    expect(decodeRequest(encodeRequest(got!.request))).toEqual(request)
    expect(await session.threadRuns()).toMatchObject({ value: [{ ...thread, state: 'queued' }] })
  })

  it('carries the thread context a new sandbox is told (#165)', async () => {
    const { deps, queue } = setup()
    const before = { eventId: 'E2', eventTs: '2.0' }
    await handoffConversation(deps)({ ...conversation, context: 'earlier', before })
    const [got] = await queue.receive(10, 0)
    expect(decodeRequest(encodeRequest(got!.request)).conversation).toMatchObject({
      ...{ prompt: 'fix it', context: 'earlier', before },
    })
    const malformed = {
      ...got!.request,
      conversation: { ...got!.request.conversation, before: { eventTs: 2 } },
    }
    expect(() => decodeRequest(JSON.stringify(malformed))).toThrow('Invalid run request')
    const odd = { ...got!.request, conversation: { ...got!.request.conversation, context: 7 } }
    expect(() => decodeRequest(JSON.stringify(odd))).toThrow('Invalid run request')
  })

  it('a runner that cannot start leaves nothing queued', async () => {
    const { deps, queue, session } = setup(async () => {
      throw new Error('boom')
    })
    expect(await handoffConversation(deps)(conversation)).toBe(false)
    expect(queue.size).toBe(0)
    expect(await session.threadRuns()).toEqual({ available: true, value: [] })
  })

  it('refuses a request that names neither a skill nor a conversation', () => {
    expect(() => decodeRequest('{"id":"1","threadTs":"1.1"}')).toThrow('Invalid run request')
  })
})

describe('thread run record of a handoff (#160)', () => {
  const ctx = { teamId: 'T1', threadTs: '1.1', channelId: 'C1', repo: 'o/r' }

  it('shows the thread as queued until the runner takes the request', async () => {
    const { executor, session } = setup()
    await executor.run(invocation, ctx)
    expect(await session.threadRuns()).toEqual({
      available: true,
      value: [
        {
          id: 'id-1',
          teamId: 'T1',
          channelId: 'C1',
          threadTs: '1.1',
          state: 'queued',
          at: expect.any(String),
        },
      ],
    })
  })

  it('leaves no record when the request was not queued', async () => {
    const { executor, session, queue } = setup()
    queue.send = () => Promise.reject(new Error('queue down'))
    expect((await executor.run(invocation, ctx)).status).toBe('failed')
    expect(await session.threadRuns()).toEqual({ available: true, value: [] })
  })

  it('hands the run over when the record cannot be written', async () => {
    const { executor, session, queue } = setup()
    session.putThreadRun = () => Promise.reject(new Error('store down'))
    expect((await executor.run(invocation, ctx)).status).toBe('stopped')
    expect(queue.size).toBe(1)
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

  it('repeats a no-op start while draining until the instance was stopped', async () => {
    const marker = new InMemoryDrainMarker()
    await marker.set()
    const before = ['running', 'running', 'stopped']
    let calls = 0
    const client = {
      send: async () => {
        calls++
        return { StartingInstances: [{ PreviousState: { Name: before.shift() } }] }
      },
    }
    await ec2Starter('i-1', client as never, async () => {}, marker).start()
    expect(calls).toBe(3)
  })

  it('a no-op start on a running instance is final when not draining', async () => {
    let calls = 0
    const client = {
      send: async () => {
        calls++
        return { StartingInstances: [{ PreviousState: { Name: 'running' } }] }
      },
    }
    await ec2Starter('i-1', client as never, async () => {}, new InMemoryDrainMarker()).start()
    expect(calls).toBe(1)
  })
})

it('the plugin skills of a run cross the queue, for a skill and for a conversation', async () => {
  const { queue, executor, deps } = setup()
  const plugins = [
    {
      ...{ repo: 'acme/skills', commit: 'a'.repeat(40), plugin: 'flow' },
      ...{ name: 'notes', dir: 'p/skills/notes' },
    },
  ]
  await executor.run({ ...invocation, plugin: 'flow', plugins }, { threadTs: '1.1' })
  const thread = { teamId: 'T1', channelId: 'C1', threadTs: '1.1' }
  await handoffConversation(deps)({ thread, repo: 'o/r', prompt: 'fix it', plugins })
  const queued = await queue.receive(10, 0)
  const crossed = queued.map(q => decodeRequest(encodeRequest(q.request)))
  expect(crossed.map(r => r.invocation?.plugins ?? r.conversation?.plugins)).toEqual([
    plugins,
    plugins,
  ])
})
