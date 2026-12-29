import { type ConfigStore, type ProviderId, type ProviderSettings } from '@learnn/shared'
import { InMemorySecrets } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  listProviders,
  saveProvider,
  saveSubscription,
  type KeyVerdict,
  type ProviderAdminDeps,
} from '../provider-admin.js'
import { recordingLogger } from '../test-utils/index.js'

const KEY = 'sk-sentinel-12347f2a'
const environment: ProviderSettings = {
  models: [
    { id: 'claude-x', provider: 'anthropic', effort: true },
    { id: 'claude-y', provider: 'anthropic' },
  ],
  defaultModel: 'claude-x',
  defaultEffort: 'high',
}
const gpt = { id: 'gpt-x', inputLimit: 100_000 }
const openai = { id: 'openai', on: true, models: [gpt], capUsd: 150, key: KEY }
const anthropic = { id: 'anthropic', on: true, models: [{ id: 'claude-x' }], capUsd: null }

function setup({
  verdict = 'accepted' as KeyVerdict,
  envKeys = ['anthropic'] as ProviderId[],
  config = {} as Partial<ConfigStore>,
} = {}) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const secrets = new InMemorySecrets()
  const { logger, records } = recordingLogger()
  const checked: string[] = []
  const deps: ProviderAdminDeps = {
    config: { ...ports.config, ...config },
    caps: ports.session,
    secrets,
    environment: { settings: environment, hasKey: p => envKeys.includes(p) },
    checkKey: async (id, key) => (checked.push(`${id} ${key}`), verdict),
    logger,
  }
  const save = (change: unknown) => saveProvider(deps, 'g-1', change)
  const view = async (id: string) => (await listProviders(deps)).providers.find(p => p.id === id)
  return { deps, ports, secrets, records, checked, save, view }
}

it('keeps the rotated reference and hint when a keyless subscription edit read the old version', async () => {
  const { deps, ports, secrets } = setup()
  const { config, session } = ports
  const initial = { id: 'opencode-go' as const, on: true, models: ['first'] }
  await config.saveSubscription({ ...initial, keyRef: 'provider/opencode-go:1', keyHint: 'aaaa' })
  const rotated = { ...initial, keyRef: 'provider/opencode-go:2', keyHint: 'bbbb' }
  const editing = {
    ...config,
    async getSubscription(id: typeof initial.id) {
      const stale = await config.getSubscription(id)
      await config.saveSubscription(rotated)
      return stale
    },
  }
  const edit = { ...initial, models: ['second'] }
  const result = await saveSubscription(
    { ...deps, config: editing, checkKey: async () => 'refused' },
    'g-1',
    edit,
  )
  expect(result).toEqual({ status: 'saved' })
  expect(await config.getSubscription(initial.id)).toEqual({ ...rotated, ...edit })
  expect(secrets.names).toEqual([])
  for (const model of ['first', 'second'])
    expect(await session.getTariff(model, initial.id)).toEqual({
      inputMicroPerToken: 0,
      outputMicroPerToken: 0,
    })
})

describe('provider list', () => {
  it('starts from the environment, without a hint for its keys', async () => {
    const { deps } = setup()
    expect(await listProviders(deps)).toEqual({
      defaultModel: 'claude-x',
      providers: [
        {
          id: 'anthropic',
          key: { source: 'environment' },
          on: true,
          models: [{ id: 'claude-x', effort: true }, { id: 'claude-y' }],
          capUsd: null,
        },
        { id: 'openai', key: null, on: false, models: [], capUsd: null },
        { id: 'openrouter', key: null, on: false, models: [], capUsd: null },
      ],
    })
  })
})

describe('provider list after the variable is removed', () => {
  it('ignores settings the environment seeded, which the console never saved', async () => {
    const { deps, ports } = setup()
    await ports.config.putProviderSettings({
      models: [{ id: 'gpt-x', provider: 'openai', inputLimit: 1000 }],
      defaultModel: 'gpt-x',
    })
    expect((await listProviders(deps)).defaultModel).toBe('claude-x')
  })
})

describe('key save (AC1)', () => {
  it('stores an accepted key as a secret and shows its last 4 characters', async () => {
    const { save, view, secrets, checked, ports } = setup()
    expect(await save(openai)).toEqual({ status: 'saved' })
    expect(checked).toEqual([`openai ${KEY}`])
    expect(await view('openai')).toEqual({
      id: 'openai',
      key: { source: 'console', hint: '7f2a' },
      on: true,
      models: [gpt],
      capUsd: 150,
    })
    const access = (await ports.config.getProviderSettings())?.access?.openai
    expect(await secrets.get(access?.keyRef ?? '')).toBe(KEY)
  })

  it('replaces a key', async () => {
    const { save, view, secrets, ports } = setup()
    await save(openai)
    expect(await save({ ...openai, key: 'sk-sentinel-replaced' })).toEqual({ status: 'saved' })
    expect((await view('openai'))?.key).toEqual({ source: 'console', hint: 'aced' })
    const access = (await ports.config.getProviderSettings())?.access?.openai
    expect(await secrets.get(access?.keyRef ?? '')).toBe('sk-sentinel-replaced')
  })

  it.each(['refused', 'unreachable'] as const)('saves nothing when the key is %s', async v => {
    const { deps, save, secrets, ports, records } = setup()
    await save(openai)
    const before = await ports.config.getProviderSettings()
    const refusing = { ...deps, checkKey: async () => v }
    const change = { ...openai, on: false, capUsd: 1, key: 'sk-other-key-0000' }
    expect(await saveProvider(refusing, 'g-1', change)).toEqual({ status: `key-${v}` })
    expect(await ports.config.getProviderSettings()).toEqual(before)
    expect(await ports.session.getProviderCaps()).toEqual({ openai: 150_000_000 })
    expect(secrets.names).toHaveLength(1)
    expect(records).toHaveLength(1)
  })

  it('keeps the previous key when the secrets or the store fail', async () => {
    const broken = { saveProvider: () => Promise.reject(new Error('store down')) }
    const { deps, save, secrets, ports } = setup()
    await save(openai)
    const before = await ports.config.getProviderSettings()
    const change = { ...openai, key: 'sk-other-key-0000' }
    secrets.failing = true
    await expect(save(change)).rejects.toThrow()
    secrets.failing = false
    const failing = { ...deps, config: { ...deps.config, ...broken } }
    await expect(saveProvider(failing, 'g-1', change)).rejects.toThrow('store down')
    expect(await ports.config.getProviderSettings()).toEqual(before)
    expect(await secrets.get(before?.access?.openai?.keyRef ?? '')).toBe(KEY)
  })

  it('needs a key only when the provider has none', async () => {
    const { save } = setup()
    const keyless = { id: 'openai', on: true, models: [gpt], capUsd: 150 }
    expect(await save(keyless)).toEqual({ status: 'key-required' })
    expect(await save(anthropic)).toEqual({ status: 'saved' })
    await save(openai)
    expect(await save({ ...keyless, on: false })).toEqual({ status: 'saved' })
  })
})

describe('provider settings (AC2)', () => {
  it('saves models, cap and switch, leaving the other providers alone', async () => {
    const { save, view, ports } = setup()
    await save(openai)
    const kept = await view('anthropic')
    const models = [gpt, { id: 'gpt-y', inputLimit: 5, effort: true }]
    await save({ id: 'openai', on: false, models, capUsd: 0.5 })
    expect(await view('openai')).toMatchObject({ on: false, models, capUsd: 0.5 })
    expect(await view('anthropic')).toEqual(kept)
    await save({ id: 'openai', on: true, models: [gpt], capUsd: null })
    expect(await view('openai')).toMatchObject({ on: true, models: [gpt], capUsd: null })
    expect(await ports.session.getProviderCaps()).toEqual({})
  })

  it.each([
    ['no model', { models: [] }, 'models'],
    ['a blank model id', { models: [{ ...gpt, id: ' ' }] }, 'models'],
    ['a model listed twice', { models: [gpt, gpt] }, 'models'],
    ['a model of another provider', { models: [{ ...gpt, id: 'claude-x' }] }, 'models'],
    ['no context size', { models: [{ id: 'gpt-x' }] }, 'models'],
    ['a negative cap', { capUsd: -1 }, 'capUsd'],
    ['a zero cap', { capUsd: 0 }, 'capUsd'],
    ['a cap that is not a number', { capUsd: 'many' }, 'capUsd'],
    ['a huge cap', { capUsd: 1e12 }, 'capUsd'],
    ['a key with spaces', { key: 'not a key at all' }, 'key'],
    ['an unknown provider', { id: 'acme' }, 'id'],
    ['an unknown field', { apiKey: KEY }, 'change'],
  ])('rejects %s before asking the provider', async (_, over, field) => {
    const { save, checked, ports } = setup()
    expect(await save({ ...openai, ...over })).toEqual({ status: 'invalid', field })
    expect(checked).toEqual([])
    expect(await ports.config.getProviderSettings()).toBeUndefined()
  })

  it('moves the default to the first usable model when a save makes it unusable', async () => {
    const { save, ports } = setup()
    expect(await save({ ...anthropic, models: [{ id: 'claude-y' }] })).toEqual({
      status: 'saved',
      defaultModel: 'claude-y',
    })
    await save(openai)
    expect(await save({ ...anthropic, on: false })).toEqual({
      status: 'saved',
      defaultModel: 'gpt-x',
    })
    expect((await ports.config.getProviderSettings())?.defaultModel).toBe('gpt-x')
  })

  it('can switch every provider off', async () => {
    const { save } = setup()
    expect(await save({ ...anthropic, on: false })).toEqual({ status: 'saved' })
  })
})

describe('change log', () => {
  it('names who changed what, never a value', async () => {
    const { save, records } = setup()
    await save(openai)
    await save({ id: 'openai', on: true, models: [gpt], capUsd: 99 })
    expect(records.map(r => r.obj)).toEqual([
      { actor: 'g-1', target: 'provider openai', fields: ['on', 'models', 'capUsd', 'key'] },
      { actor: 'g-1', target: 'provider openai', fields: ['capUsd'] },
    ])
    expect(JSON.stringify(records)).not.toMatch(/sentinel|7f2a|gpt-x|99/)
  })
})

it('refuses a key repeated in a model id, which would be stored and shown', async () => {
  const { save } = setup()
  const models = [{ ...gpt, id: KEY }]
  expect(await save({ ...openai, models })).toEqual({ status: 'invalid', field: 'key' })
})
