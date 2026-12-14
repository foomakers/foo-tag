import { describe, it, expect } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { isBoundChannel, boundRepo, trackerOf } from '../binding.js'

describe('channel binding', () => {
  const config = makeTestConfig()

  it('actions only the bound channel', () => {
    expect(isBoundChannel(config, 'C_LEARNN_TAG')).toBe(true)
    expect(isBoundChannel(config, 'C_OTHER')).toBe(false)
  })

  it('exposes the bound repository', () => {
    expect(boundRepo(config, 'C_LEARNN_TAG')).toBe('learnn-com/learnn-tag')
  })

  it('fails closed for an unresolvable channel id (AC-1 invalid input)', () => {
    expect(isBoundChannel(config, '')).toBe(false)
  })

  it('fails closed for any channel that is not the bound one (AC-1)', () => {
    expect(isBoundChannel(config, 'C_UNKNOWN')).toBe(false)
    expect(isBoundChannel(config, 'c_learnn_tag')).toBe(false)
  })

  it('resolves N bindings independently; the same repo may back two channels', () => {
    const multi = makeTestConfig({
      channels: [
        { channelId: 'C1', repo: 'o/a', allowlist: [], admins: [] },
        { channelId: 'C2', repo: 'o/b', allowlist: [], admins: [] },
        { channelId: 'C3', repo: 'o/a', allowlist: [], admins: [] },
      ],
    })
    expect(boundRepo(multi, 'C1')).toBe('o/a')
    expect(boundRepo(multi, 'C2')).toBe('o/b')
    expect(boundRepo(multi, 'C3')).toBe('o/a')
    expect(boundRepo(multi, 'C9')).toBeUndefined()
    expect(isBoundChannel(multi, '')).toBe(false)
  })

  it('zero bindings acts in no channel', () => {
    expect(isBoundChannel(makeTestConfig({ channels: [] }), 'C_LEARNN_TAG')).toBe(false)
  })

  it('resolves the tracker per binding, falling back to the global one', () => {
    const cfg = makeTestConfig({
      tracker: 'github',
      channels: [
        { channelId: 'C1', repo: 'o/a', allowlist: [], admins: [], tracker: 'linear' },
        { channelId: 'C2', repo: 'o/b', allowlist: [], admins: [] },
      ],
    })
    expect(trackerOf(cfg, 'C1')).toBe('linear')
    expect(trackerOf(cfg, 'C2')).toBe('github')
  })
})
