import type { ProviderSettings } from '@learnn/shared'
import { InMemorySecrets, makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { connectorKeys, currentProviders, modelRoutes, providerKey } from '../provider-access.js'
import { managedAgentsSdk } from '../sandbox.js'

const config = makeTestConfig({ openai: { apiKey: 'env-openai' } })
const settings: ProviderSettings = {
  models: [{ id: 'gpt-x', provider: 'openai', inputLimit: 1 }],
  defaultModel: 'gpt-x',
}

async function saved() {
  const secrets = new InMemorySecrets()
  const keyRef = await secrets.put('provider/openai', 'saved-openai')
  const access = { openai: { on: true, keyRef, keyHint: 'enai' } }
  return { secrets, settings: { ...settings, access } }
}

describe('provider key', () => {
  it('is the environment one until the console saves another', async () => {
    const { secrets, settings: after } = await saved()
    expect(await providerKey(config, secrets, settings, 'openai')).toBe('env-openai')
    expect(await providerKey(config, secrets, after, 'openai')).toBe('saved-openai')
  })

  it('stays the environment one on a host that shares the store but not the secrets', async () => {
    const { settings: after } = await saved()
    expect(await providerKey(config, undefined, after, 'openai')).toBe('env-openai')
  })

  it('never falls back to the environment when a saved key cannot be found', async () => {
    const { settings: after } = await saved()
    expect(await providerKey(config, new InMemorySecrets(), after, 'openai')).toBe('')
  })
})

describe('providers in force', () => {
  it('follow the store, and the environment while it is empty', async () => {
    const { ports, close } = openSqliteStorage()
    onTestFinished(() => close())
    const now = currentProviders(ports.config, config)
    const before = await now()
    expect(before.settings.defaultModel).toBe(config.anthropic.model)
    expect([before.isOn('anthropic'), before.isOn('openai'), before.isOn('openrouter')]).toEqual([
      true,
      true,
      false,
    ])
    const off = { ...settings, access: { openai: { on: false } } }
    await ports.config.putProviderSettings(off)
    const after = await now()
    expect([after.settings, after.isOn('openai')]).toEqual([off, false])
  })
})

it('grants a pi run its own route only, while the provider is on', async () => {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const { secrets, settings: after } = await saved()
  await ports.config.putProviderSettings(after)
  const routes = modelRoutes(config, ports.config, secrets)
  const route = { provider: 'openai', model: 'gpt-x' } as const
  expect(await routes(route)).toEqual({ apiKey: 'saved-openai', inputLimit: 1, effort: undefined })
  expect(await routes({ ...route, model: 'gpt-y' })).toBeUndefined()
  expect(await routes({ ...route, provider: 'openrouter' })).toBeUndefined()
  await ports.config.putProviderSettings({ ...settings, access: { openai: { on: false } } })
  expect(await routes(route)).toBeUndefined()
})

it('providers in force ignore settings seeded from a variable that is gone', async () => {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  await ports.config.putProviderSettings(settings)
  const now = await currentProviders(ports.config, makeTestConfig())()
  expect(now.settings.defaultModel).toBe(makeTestConfig().anthropic.model)
})

it('providers in force are none on a new installation, then the one the console saved (#174)', async () => {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const fresh = { ...makeTestConfig(), anthropic: undefined }
  const now = currentProviders(ports.config, fresh)
  const before = await now()
  expect(before.settings.models).toEqual([])
  expect(before.isOn('anthropic')).toBe(false)
  const { secrets, settings: after } = await saved()
  await ports.config.putProviderSettings(after)
  const { settings: inForce, isOn } = await now()
  expect([isOn('openai'), isOn('anthropic')]).toEqual([true, false])
  expect(await providerKey(fresh, secrets, inForce, 'openai')).toBe('saved-openai')
})

it('a Managed Agents run without the environment key is refused, naming it (#174)', () => {
  expect(() => managedAgentsSdk({ ...makeTestConfig(), anthropic: undefined })).toThrow(
    /ANTHROPIC_API_KEY/,
  )
})

it('a Connector key comes from where its reference points', async () => {
  const secrets = new InMemorySecrets()
  const ref = await secrets.put('connector/crm', 'saved-crm')
  const key = connectorKeys(secrets, name => `env ${name}`)
  expect([await key(ref), await key('CRM_KEY')]).toEqual(['saved-crm', 'env CRM_KEY'])
  expect(await connectorKeys(undefined, () => 'env')(ref)).toBeUndefined()
})
