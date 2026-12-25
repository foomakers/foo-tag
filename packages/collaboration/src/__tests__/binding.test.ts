import { describe, it, expect } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import type { ChannelBindingItem } from '@learnn/shared'
import { bindingReader, isBoundChannel, boundRepo, trackerOf } from '../binding.js'

describe('stored binding gate (#176)', () => {
  function setup(...ids: string[]) {
    const state = { now: 0, reads: 0, errors: [] as unknown[], ids, down: false }
    const listBindings = async (): Promise<ChannelBindingItem[]> => {
      state.reads++
      if (state.down) throw new Error('store down')
      return state.ids.map(channelId => ({ channelId, allowlist: [], admins: [] }))
    }
    const reader = bindingReader(
      { listBindings },
      { now: () => state.now, onError: error => void state.errors.push(error) },
    )
    return { state, reader }
  }

  it.each([
    ['C1', true],
    ['C_UNKNOWN', false],
    ['c1', false],
    ['', false],
  ])('knows the linked channels only: %j', async (channelId, known) => {
    expect(await setup('C1').reader.isKnown(channelId)).toBe(known)
  })

  it('reads the store once per 60 s, and knows a new link by then', async () => {
    const { state, reader } = setup('C1')
    await Promise.all([reader.isKnown('C1'), reader.isKnown('C2')])
    state.ids = ['C1', 'C2']
    state.now = 59_999
    expect(await reader.isKnown('C2')).toBe(false)
    expect(state.reads).toBe(1)
    state.now = 60_000
    expect(await reader.isKnown('C2')).toBe(true)
    expect(state.reads).toBe(2)
  })

  it('fails closed on a read error once the cache expired, then recovers', async () => {
    const { state, reader } = setup('C1')
    await reader.isKnown('C1')
    state.down = true
    state.now = 59_999
    expect(await reader.isKnown('C1')).toBe(true)
    state.now = 60_000
    expect(await reader.isKnown('C1')).toBe(false)
    expect(state.errors).toHaveLength(1)
    state.down = false
    expect(await reader.isKnown('C1')).toBe(true)
  })
})

describe('channel binding', () => {
  const config = makeTestConfig()
  const withChatOnly = makeTestConfig({
    channels: [...config.channels, { channelId: 'C_CHAT', allowlist: [], admins: [] }],
  })

  it('does not count a chat-only channel as bound', () => {
    expect(isBoundChannel(withChatOnly, 'C_CHAT')).toBe(false)
  })

  it('returns no repository for a chat-only channel', () => {
    expect(boundRepo(withChatOnly, 'C_CHAT')).toBeUndefined()
  })

  it('actions only the bound channel', () => {
    expect(isBoundChannel(config, 'C_FOO_TAG')).toBe(true)
    expect(isBoundChannel(config, 'C_OTHER')).toBe(false)
  })

  it('exposes the bound repository', () => {
    expect(boundRepo(config, 'C_FOO_TAG')).toBe('foomakers/foo-tag')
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
    expect(isBoundChannel(makeTestConfig({ channels: [] }), 'C_FOO_TAG')).toBe(false)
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
