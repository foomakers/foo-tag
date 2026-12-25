import { describe, expect, it } from 'vitest'
import type { SandboxSnapshot, ThreadSandbox } from '@learnn/shared'
import { planResume, sandboxState } from './thread-sandbox.js'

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
