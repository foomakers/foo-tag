import { describe, expect, it } from 'vitest'
import type { ProviderId, ProviderSettings } from '@learnn/shared'
import { allowedModels, resolveModel } from '../model-settings.js'

const claude = { id: 'claude-a', provider: 'anthropic' as const, effort: true }
const plain = { id: 'claude-plain', provider: 'anthropic' as const }
const gpt = { id: 'gpt-b', provider: 'openai' as const, inputLimit: 1000, effort: true }
const router = { id: 'or-c', provider: 'openrouter' as const, inputLimit: 1000 }
const settings: ProviderSettings = {
  models: [router, claude, gpt, plain],
  defaultModel: 'claude-a',
}
const withEffort: ProviderSettings = { ...settings, defaultEffort: 'medium' }
const all = () => true
const without = (off: ProviderId) => (p: ProviderId) => p !== off

describe('resolveModel', () => {
  it.each([
    { name: 'org default', settings, thread: {}, expected: { model: claude } },
    {
      name: 'org default with its effort',
      settings: withEffort,
      thread: {},
      expected: { model: claude, effort: 'medium' },
    },
    { name: 'thread model', settings, thread: { model: 'gpt-b' }, expected: { model: gpt } },
    {
      name: 'thread effort only, on the default model',
      settings: withEffort,
      thread: { effort: 'high' as const },
      expected: { model: claude, effort: 'high' },
    },
    {
      name: 'thread model only, with the default effort',
      settings: withEffort,
      thread: { model: 'gpt-b' },
      expected: { model: gpt, effort: 'medium' },
    },
    {
      name: 'thread model and effort',
      settings: withEffort,
      thread: { model: 'gpt-b', effort: 'low' as const },
      expected: { model: gpt, effort: 'low' },
    },
    {
      name: 'the unset effort of a Managed Agents sandbox over the default',
      settings: withEffort,
      thread: { model: 'claude-a', lockedAgent: 'managed-agents' as const },
      expected: { model: claude },
    },
    {
      name: 'thread effort dropped by a model without effort',
      settings,
      thread: { model: 'claude-plain', effort: 'high' as const },
      expected: { model: plain },
    },
    {
      name: 'default effort dropped by a model without effort',
      settings: withEffort,
      thread: { model: 'or-c' },
      expected: { model: router },
    },
  ])('$name', ({ settings, thread, expected }) => {
    expect(resolveModel(settings, thread, all)).toStrictEqual({ ok: true, ...expected })
  })

  it('refuses a model that is not listed, without falling back', () => {
    expect(resolveModel(settings, { model: 'gone' }, all)).toStrictEqual({
      ok: false,
      requested: 'gone',
      origin: 'thread',
      allowed: ['or-c', 'claude-a', 'gpt-b', 'claude-plain'],
    })
  })

  it('refuses a listed model whose provider is off', () => {
    expect(resolveModel(settings, { model: 'gpt-b' }, without('openai'))).toStrictEqual({
      ok: false,
      requested: 'gpt-b',
      origin: 'thread',
      allowed: ['or-c', 'claude-a', 'claude-plain'],
    })
  })

  it('refuses the org default when its provider is off', () => {
    expect(resolveModel(settings, {}, without('anthropic'))).toStrictEqual({
      ok: false,
      requested: 'claude-a',
      origin: 'default',
      allowed: ['or-c', 'gpt-b'],
    })
  })
})

describe('resolveModel with channel defaults (#158)', () => {
  const channel = { model: 'gpt-b', effort: 'low' as const }

  it.each([
    {
      name: 'channel default over org',
      thread: {},
      channel,
      expected: { model: gpt, effort: 'low' },
    },
    {
      name: 'channel model only, with the org effort',
      thread: {},
      channel: { model: 'gpt-b' },
      expected: { model: gpt, effort: 'medium' },
    },
    {
      name: 'channel effort only, on the org model',
      thread: {},
      channel: { effort: 'low' as const },
      expected: { model: claude, effort: 'low' },
    },
    {
      name: 'thread model over the channel one, keeping the channel effort',
      thread: { model: 'claude-a' },
      channel,
      expected: { model: claude, effort: 'low' },
    },
    {
      name: 'thread effort over the channel one, keeping the channel model',
      thread: { effort: 'high' as const },
      channel,
      expected: { model: gpt, effort: 'high' },
    },
    {
      name: 'cleared channel fields fall back to org',
      thread: {},
      channel: {},
      expected: { model: claude, effort: 'medium' },
    },
  ])('$name', ({ thread, channel, expected }) => {
    expect(resolveModel(withEffort, thread, all, channel)).toStrictEqual({ ok: true, ...expected })
  })

  it('refuses a channel model no longer allowed, unless the thread overrides it', () => {
    const gone = { model: 'gone' }
    expect(resolveModel(settings, {}, all, gone)).toStrictEqual({
      ok: false,
      requested: 'gone',
      origin: 'channel',
      allowed: ['or-c', 'claude-a', 'gpt-b', 'claude-plain'],
    })
    expect(resolveModel(settings, { model: 'gpt-b' }, all, gone)).toStrictEqual({
      ok: true,
      model: gpt,
    })
  })
})

describe('allowedModels', () => {
  it('keeps the settings order', () => {
    expect(allowedModels(settings, all)).toEqual(['or-c', 'claude-a', 'gpt-b', 'claude-plain'])
  })

  it('skips providers that are off', () => {
    expect(allowedModels(settings, without('openrouter'))).toEqual([
      'claude-a',
      'gpt-b',
      'claude-plain',
    ])
  })
})
