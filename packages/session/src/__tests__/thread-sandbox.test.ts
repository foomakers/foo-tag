import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { SandboxSnapshot, ThreadSandbox } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { jobKey } from '../job-key.js'
import {
  endCrashedSandboxes,
  planResume,
  sandboxState,
  stopIdleSandbox,
} from '../thread-sandbox.js'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const ended = 1_000_000

const snapshot = (over: Partial<SandboxSnapshot> = {}): SandboxSnapshot => ({
  ...{ environmentId: 'e1', agent: 'pi', provider: 'anthropic', model: 'm' },
  ...{ setupScript: '', variables: [] },
  ...over,
})
const record = (over: Partial<ThreadSandbox> = {}): ThreadSandbox => ({
  ...{ conversation: 'c', agent: 'pi', sandboxId: 's1', state: 'idle' },
  ...{ startedAt: 0, lastRunEndedAt: ended, results: [] },
  snapshot: snapshot(),
  ...over,
})
const managed = (over: Partial<ThreadSandbox> = {}) =>
  record({ agent: 'managed-agents', snapshot: snapshot({ agent: 'managed-agents' }), ...over })

describe('planResume', () => {
  it.each<[string, ThreadSandbox | undefined, number, ReturnType<typeof planResume>]>([
    ['pi inside the default 30 minutes', record(), ended + 30 * MINUTE - 1, 'same-sandbox'],
    ['pi once they elapsed', record(), ended + 30 * MINUTE, 'new-sandbox'],
    [
      'pi inside its own minutes',
      record({ snapshot: snapshot({ autoStopMinutes: 240 }) }),
      ended + 240 * MINUTE - 1,
      'same-sandbox',
    ],
    [
      'Claude Code cannot resume',
      record({ agent: 'claude-code', snapshot: snapshot({ agent: 'claude-code' }) }),
      ended,
      'new-sandbox',
    ],
    ['0 minutes', record({ snapshot: snapshot({ autoStopMinutes: 0 }) }), ended, 'new-sandbox'],
    ['stopped', record({ state: 'stopped' }), ended, 'new-sandbox'],
    ['a crashed run', record({ state: 'active' }), ended, 'new-sandbox'],
    ['none', undefined, ended, 'new-sandbox'],
    ['Managed Agents, days later', managed(), 30 * DAY - 1, 'same-session'],
    ['Managed Agents after its files expired', managed(), 30 * DAY, 'new-sandbox'],
    ['Managed Agents stopped', managed({ state: 'stopped' }), ended, 'new-sandbox'],
  ])('%s', (_, sandbox, now, plan) => {
    expect(planResume(sandbox, now)).toBe(plan)
  })

  it.each(['pi', 'managed-agents'] as const)('without an environment %s is not kept', agent => {
    const { snapshot, ...bare } = record({ agent })
    expect(snapshot).toBeDefined()
    expect(planResume(bare, ended)).toBe('new-sandbox')
  })
})

describe('sandboxState', () => {
  it('shows an idle sandbox past its time as stopped', () => {
    expect(sandboxState(record(), ended)).toBe('idle')
    expect(sandboxState(record(), ended + 30 * MINUTE)).toBe('stopped')
    expect(sandboxState(record({ state: 'active' }), ended)).toBe('active')
  })
})

it('at the start of the service no pi sandbox is left from before; sessions are', async () => {
  const { threadSandboxes } = openSqliteStorage().ports.execution
  const before = [
    record({ conversation: 'idle', sandboxId: 'box-1' }),
    record({ conversation: 'crashed', sandboxId: 'box-2', state: 'active' }),
    record({ conversation: 'ended', sandboxId: 'box-3', state: 'stopped' }),
    managed({ conversation: 'session' }),
    managed({ conversation: 'running', state: 'active' }),
  ]
  for (const sandbox of before) await threadSandboxes.put(sandbox)
  const removed: string[] = []
  await endCrashedSandboxes(threadSandboxes, async id => {
    removed.push(id)
    if (id === 'box-1') throw new Error('no Docker here')
  })
  expect(removed.sort()).toEqual(['box-1', 'box-2'])
  const states = (await threadSandboxes.list()).map(s => [s.conversation, s.state])
  expect(Object.fromEntries(states)).toEqual({
    ...{ idle: 'stopped', crashed: 'stopped', ended: 'stopped' },
    ...{ session: 'idle', running: 'active' },
  })
})

it('can retry an idle Managed Agents capture after a failed notice without reopening its session', async () => {
  const { ports, close } = openSqliteStorage()
  onTestFinished(close)
  const store = ports.execution.threadSandboxes
  const thread = { teamId: 'T1', channelId: 'C1', threadTs: '1.1' }
  const conversation = jobKey(thread)
  const idle = managed({ conversation })
  await store.put(idle)
  const capture = vi.fn(async () => {})
  capture.mockRejectedValueOnce(new Error('patch notice unsent'))
  const stop = () =>
    stopIdleSandbox({ sandboxes: { store, capture, now: () => ended }, stop: vi.fn() }, thread)
  await expect(stop()).rejects.toThrow('patch notice unsent')
  expect(await store.get(conversation)).toMatchObject({
    state: 'stopped',
    sandboxId: idle.sandboxId,
  })
  expect(await stop()).toBe(true)
  expect(capture).toHaveBeenCalledTimes(2)
  expect(await stop()).toBe(false)
})
