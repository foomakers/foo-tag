import { describe, expect, it } from 'vitest'
import {
  allowedModels,
  legacyProviderSettings,
  providerAccess,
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

describe('providerAccess', () => {
  const anthropic = { apiKey: 'k', model: 'claude-env' }

  it('allows the listed models whose provider has a key', () => {
    const providers = valid as ProviderSettings
    const on = providerAccess({ anthropic, providers, openai: { apiKey: 'k' } })
    expect(on.settings).toEqual(valid)
    expect(allowedModels(on.settings, on.isOn)).toEqual(['claude-x', 'gpt-x'])
    const off = providerAccess({ anthropic, providers })
    expect(allowedModels(off.settings, off.isOn)).toEqual(['claude-x'])
  })

  it('without settings, allows the single configured model', () => {
    const { settings, isOn } = providerAccess({ anthropic })
    expect(allowedModels(settings, isOn)).toEqual(['claude-env'])
  })
})
