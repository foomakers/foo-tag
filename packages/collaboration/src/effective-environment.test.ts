import { describe, expect, it } from 'vitest'
import type { ConstraintRefusal, EnvironmentItem } from '@learnn/shared'
import { resolveEffectiveEnvironment } from './effective-environment.js'

const base: EnvironmentItem = {
  id: 'e-org',
  name: 'Org',
  agent: 'pi',
  provider: 'anthropic',
  model: 'm-1',
  setupScript: '',
  variables: [],
}
const channelEnv = { ...base, id: 'e-channel', name: 'Channel' }
const threadEnv = { ...base, id: 'e-thread', name: 'Thread' }
const environments = [base, channelEnv, threadEnv]
const ids = { thread: 'e-thread', channel: 'e-channel', orgDefault: 'e-org' }
const reason: ConstraintRefusal = { field: 'model', allowed: ['m-2'] }

type Levels = Partial<Record<keyof typeof ids, string | undefined>>

const resolve = (levels: Levels, refused: string[] = []) =>
  resolveEffectiveEnvironment({
    ...levels,
    environments,
    check: e => (refused.includes(e.id) ? reason : undefined),
  })

describe('resolveEffectiveEnvironment (AC2)', () => {
  it.each([
    ['the thread over channel and org', ids, 'thread', threadEnv],
    ['the thread over the org', { ...ids, channel: undefined }, 'thread', threadEnv],
    ['the channel over the org', { ...ids, thread: undefined }, 'channel', channelEnv],
    ['the org default alone', { orgDefault: 'e-org' }, 'org', base],
  ])('takes %s', (_, levels, level, environment) => {
    expect(resolve(levels)).toStrictEqual({ level, environment })
  })

  it('gives none when no level chose', () => {
    expect(resolve({})).toBeUndefined()
  })

  it.each([
    ['thread', ids, 'e-thread'],
    ['channel', { ...ids, thread: undefined }, 'e-channel'],
    ['org', { orgDefault: 'e-org' }, 'e-org'],
  ])('an invalid %s choice is reported, with no fallback', (level, levels, id) => {
    expect(resolve(levels, [id])).toStrictEqual({ level, invalid: id, reason })
  })

  it('an unknown id is invalid too', () => {
    expect(resolve({ ...ids, thread: 'gone' })).toStrictEqual({
      level: 'thread',
      invalid: 'gone',
      reason: 'unknown',
    })
  })

  it('a lower level that is invalid does not matter', () => {
    expect(resolve(ids, ['e-channel', 'e-org'])).toStrictEqual({
      level: 'thread',
      environment: threadEnv,
    })
  })
})
