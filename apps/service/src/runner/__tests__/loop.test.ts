import { describe, expect, it, vi } from 'vitest'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { claimRun } from '../claim.js'
import { IdleStop } from '../idle.js'
import { runLoop } from '../loop.js'
import { InMemoryRunQueue, type Received, type RunQueue } from '../queue.js'
import type { RunRequest } from '../request.js'
import { InMemoryStopStore } from '../stop.js'

const request = (id: string): RunRequest => ({
  id,
  threadTs: `${id}.1`,
  invocation: {
    channelId: 'C1',
    repo: 'o/r',
    skill: 'refine',
    input: '',
    grants: { connectors: [], levels: [] },
  },
})

const tick = () => new Promise<void>(r => setImmediate(r))

/** A queue whose receive yields to the event loop, like a real long poll. */
function pollingQueue(inner = new InMemoryRunQueue()): InMemoryRunQueue {
  const receive = inner.receive.bind(inner)
  inner.receive = async (max, wait): Promise<Received[]> => {
    await tick()
    return receive(max, wait)
  }
  return inner
}

function harness(over: Partial<Parameters<typeof runLoop>[0]> = {}) {
  const abort = new AbortController()
  const queue = pollingQueue()
  const stops = new InMemoryStopStore()
  const { integrity } = sqlitePorts(openTestDb())
  const executed: string[] = []
  const shutdown = vi.fn()
  const deps = {
    queue: queue as RunQueue,
    claim: (r: RunRequest) => claimRun(integrity, r),
    execute: async (r: RunRequest) => void executed.push(r.id),
    stops,
    stopRun: async () => {},
    idle: new IdleStop(60_000, shutdown),
    signal: abort.signal,
    stopPollMs: 0,
    sleep: tick,
    ...over,
  }
  const until = async (done: () => boolean, beforeStop: () => void | Promise<void> = () => {}) => {
    const drive = async () => {
      try {
        for (let i = 0; i < 500 && !done(); i++) await tick()
        await beforeStop()
      } finally {
        abort.abort()
      }
    }
    await Promise.all([runLoop(deps), drive()])
  }
  return { queue, stops, executed, shutdown, until, abort }
}

describe('runner loop', () => {
  it('claims a threadless build once and deletes both deliveries', async () => {
    const h = harness()
    const request = { id: 'attempt', build: 'claude-code' } as const
    await h.queue.send(request)
    await h.queue.send(request)
    await h.until(() => h.queue.size === 0)
    expect(h.executed).toEqual(['attempt'])
    expect(h.queue.size).toBe(0)
  })

  it('runs a duplicate request once and deletes both deliveries', async () => {
    const h = harness()
    await h.queue.send(request('a'))
    await h.queue.send(request('a'))
    await h.until(() => h.queue.size === 0)
    expect(h.executed).toEqual(['a'])
  })

  it('runs at most four containers at once', async () => {
    let active = 0
    let peak = 0
    const release: (() => void)[] = []
    const h = harness({
      execute: async () => {
        peak = Math.max(peak, ++active)
        await new Promise<void>(r => release.push(r))
        active--
      },
    })
    for (let i = 0; i < 6; i++) await h.queue.send(request(`r${i}`))
    await h.until(
      () => release.length >= 4,
      () => {
        expect(peak).toBe(4)
        expect(h.queue.size).toBe(6)
        release.forEach(r => r())
      },
    )
  })

  it('waits for the preceding run in the same thread before dispatch', async () => {
    const first = Promise.withResolvers<void>()
    const execute = vi.fn(async (work: RunRequest) => {
      if (work.id === 'first') await first.promise
    })
    const h = harness({ execute })
    await h.queue.send(request('first'))
    await h.queue.send({ ...request('second'), threadTs: 'first.1' })
    await h.queue.send(request('other'))
    const loop = h.until(
      () => execute.mock.calls.some(([work]) => work.id === 'other'),
      async () => {
        await tick()
        first.resolve()
        expect(execute.mock.calls.map(([work]) => work.id)).toEqual(['first', 'other'])
      },
    )
    await loop
    expect(execute.mock.calls.map(([work]) => work.id)).toEqual(['first', 'other', 'second'])
  })

  it('leaves a failed request queued for redelivery', async () => {
    const h = harness({
      execute: async () => {
        throw new Error('boom')
      },
    })
    await h.queue.send(request('x'))
    await h.until(() => false)
    expect(h.queue.size).toBe(1)
  })

  it('stops a recorded thread within a poll', async () => {
    const stopRun = vi.fn(async () => {})
    const h = harness({ stopRun })
    const target = { teamId: 'T1', channelId: 'C1', threadTs: '9.9' }
    await h.stops.request(target)
    await h.until(() => stopRun.mock.calls.length > 0)
    expect(stopRun).toHaveBeenCalledWith(target)
    expect(await h.stops.pending()).toEqual([])
  })

  it('powers off once when idle and never while a run is active', async () => {
    let now = 0
    const shutdown = vi.fn()
    const release: (() => void)[] = []
    const h = harness({
      now: () => now,
      idle: new IdleStop(60_000, shutdown, () => now),
      execute: async () => {
        await new Promise<void>(r => release.push(r))
      },
    })
    await h.queue.send(request('long'))
    await h.until(
      () => release.length === 1,
      async () => {
        now += 10 * 60_000
        for (let i = 0; i < 20; i++) await tick()
        expect(shutdown).not.toHaveBeenCalled()
        release[0]?.()
      },
    )
    expect(shutdown).not.toHaveBeenCalled()
  })

  it('powers off after the idle window with an empty queue', async () => {
    let now = 0
    const shutdown = vi.fn()
    const h = harness({ now: () => now, idle: new IdleStop(60_000, shutdown, () => now) })
    const loop = h.until(() => shutdown.mock.calls.length > 0)
    now += 61_000
    await loop
    expect(shutdown).toHaveBeenCalledTimes(1)
  })

  it('stops receiving once the idle power-off fired', async () => {
    let now = 0
    const shutdown = vi.fn()
    const h = harness({ now: () => now, idle: new IdleStop(60_000, shutdown, () => now) })
    now += 61_000
    await h.until(
      () => shutdown.mock.calls.length > 0,
      async () => {
        await h.queue.send(request('late'))
        for (let i = 0; i < 20; i++) await tick()
      },
    )
    expect(h.executed).toEqual([])
    expect(h.queue.size).toBe(1)
  })
})

describe('kept sandboxes (#165)', () => {
  it('power-off waits for the last one, then for the whole idle window', async () => {
    let now = 0
    let count = 1
    const shutdown = vi.fn()
    const h = harness({
      now: () => now,
      idle: new IdleStop(60_000, shutdown, () => now),
      kept: { count: () => count, stop: async () => {} },
    })
    const settle = async () => {
      for (let i = 0; i < 20; i++) await tick()
    }
    await h.until(
      () => true,
      async () => {
        now += 240 * 60_000
        await settle()
        expect(shutdown).not.toHaveBeenCalled()
        count = 0
        now += 59_000
        await settle()
        expect(shutdown).not.toHaveBeenCalled()
        now += 1_000
        await settle()
        expect(shutdown).toHaveBeenCalledTimes(1)
      },
    )
  })

  it('stops them when the service ends, after its runs', async () => {
    const order: string[] = []
    const h = harness({
      execute: async () => void order.push('run'),
      kept: { count: () => 1, stop: async () => void order.push('stop kept') },
    })
    await h.queue.send(request('a'))
    await h.until(() => order.length > 0)
    expect(order).toEqual(['run', 'stop kept'])
  })

  it('applies a stop sent before a request ahead of its run', async () => {
    const order: string[] = []
    const h = harness({
      stopPollMs: 60_000,
      execute: async () => void order.push('run'),
      stopRun: async () => void order.push('stop'),
    })
    const target = { teamId: 'T1', channelId: 'C1', threadTs: 'a.1' }
    const receive = h.queue.receive.bind(h.queue)
    let polls = 0
    h.queue.receive = async (max, wait) => {
      if (++polls === 3) {
        await h.stops.request(target)
        await h.queue.send(request('a'))
      }
      return receive(max, wait)
    }
    await h.until(() => order.includes('run'))
    expect(order).toEqual(['stop', 'run'])
  })
})
