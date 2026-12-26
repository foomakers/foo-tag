import { describe, expect, it } from 'vitest'
import {
  allowedModels,
  legacyProviderSettings,
  providerSettingsItemSchema,
  type ProviderSettings,
} from '../provider-settings.js'

const valid = {
  models: [
    { id: 'claude-x', provider: 'anthropic', effort: true },
    { id: 'gpt-x', provider: 'openai', inputLimit: 1000 },
  ],
  defaultModel: 'gpt-x',
  defaultEffort: 'low',
}

describe('providerSettingsItemSchema', () => {
  it('accepts a valid document', () => {
    expect(providerSettingsItemSchema.parse(valid)).toEqual(valid)
  })

  it.each([
    ['empty models', { ...valid, models: [] }],
    ['duplicate ids', { ...valid, models: [valid.models[0], valid.models[0]] }],
    ['default not listed', { ...valid, defaultModel: 'nope' }],
    [
      'non-Anthropic without inputLimit',
      { ...valid, models: [{ id: 'gpt-x', provider: 'openai' }] },
    ],
    ['unknown provider', { ...valid, models: [{ id: 'm', provider: 'x', inputLimit: 1 }] }],
    [
      'OpenCode Go as a chat provider',
      { ...valid, models: [{ id: 'gpt-x', provider: 'opencode-go', inputLimit: 1000 }] },
    ],
    ['bad effort', { ...valid, defaultEffort: 'max' }],
    ['non-positive inputLimit', { ...valid, models: [{ ...valid.models[1], inputLimit: 0 }] }],
    ['top-level apiKey', { ...valid, apiKey: 'sk-secret' }],
    ['model apiKey', { ...valid, models: [{ ...valid.models[0], apiKey: 'sk-secret' }] }],
  ])('refuses %s', (_name, doc) => {
    expect(providerSettingsItemSchema.safeParse(doc).success).toBe(false)
  })

  it('never echoes the refused value', () => {
    const result = providerSettingsItemSchema.safeParse({ ...valid, apiKey: 'sk-secret' })
    expect(JSON.stringify(result.error?.issues)).not.toContain('sk-secret')
  })
})

describe('legacyProviderSettings', () => {
  it('is one Anthropic model, no effort', () => {
    const legacy = legacyProviderSettings('claude-x')
    expect(legacy).toEqual({
      models: [{ id: 'claude-x', provider: 'anthropic' }],
      defaultModel: 'claude-x',
    })
    expect(providerSettingsItemSchema.safeParse(legacy).success).toBe(true)
  })
})

describe('allowedModels', () => {
  it('lists the models whose provider is on', () => {
    const settings = valid as ProviderSettings
    expect(allowedModels(settings, () => true)).toEqual(['claude-x', 'gpt-x'])
    expect(allowedModels(settings, p => p === 'anthropic')).toEqual(['claude-x'])
  })
})
