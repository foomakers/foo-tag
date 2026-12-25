import type { ProviderId, ProviderSettings } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { readSetupState, type SetupDeps } from './setup-state.js'

const none: ProviderSettings = { models: [], defaultModel: '' }
const openai: ProviderSettings = {
  models: [{ id: 'gpt-x', provider: 'openai', inputLimit: 1000 }],
  defaultModel: 'gpt-x',
  access: { openai: { on: true, keyRef: 'provider/openai:1', keyHint: '7f2a' } },
}
const savedChat = {
  client: 'slack' as const,
  botUserId: 'UNEW',
  botName: 'saved',
  access: { botTokenRef: 'slack/bot-token:1', signingSecretRef: 'slack/signing-secret:1' },
}

interface Environment {
  slack?: { botName: string }
  telegram?: boolean
  keys?: ProviderId[]
  settings?: ProviderSettings
}

function setup({ slack, telegram = false, keys = [], settings = none }: Environment = {}) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const deps: SetupDeps = {
    config: ports.config,
    environment: {
      slack,
      telegram,
      providers: { settings, hasKey: p => keys.includes(p) },
    },
  }
  return { config: ports.config, state: () => readSetupState(deps) }
}

describe('setup state (AC4)', () => {
  it('starts at Slack on a new installation', async () => {
    const { state } = setup()
    expect(await state()).toEqual({ slack: null, telegram: false, provider: null, next: 'slack' })
  })

  it('resumes at the provider once Slack is saved', async () => {
    const { config, state } = setup()
    await config.putWorkspace(savedChat)
    expect(await state()).toEqual({
      slack: { source: 'console', botName: 'saved' },
      telegram: false,
      provider: null,
      next: 'provider',
    })
  })

  it('still asks for Slack when only the provider is saved', async () => {
    const { config, state } = setup()
    await config.putProviderSettings(openai)
    expect(await state()).toMatchObject({ slack: null, provider: 'openai', next: 'slack' })
  })

  it('is complete with both', async () => {
    const { config, state } = setup()
    await config.putWorkspace(savedChat)
    await config.putProviderSettings(openai)
    expect(await state()).toMatchObject({ provider: 'openai', next: null })
  })

  it('counts what the environment configures', async () => {
    const { state } = setup({
      slack: { botName: 'env' },
      keys: ['anthropic'],
      settings: { models: [{ id: 'claude-x', provider: 'anthropic' }], defaultModel: 'claude-x' },
    })
    expect(await state()).toEqual({
      slack: { source: 'environment', botName: 'env' },
      telegram: false,
      provider: 'anthropic',
      next: null,
    })
  })

  it('misses the provider while the one with a key has no model', async () => {
    const { state } = setup({ telegram: true, keys: ['openai'] })
    expect(await state()).toMatchObject({ provider: null, next: 'provider' })
  })

  it('shows the console value over the environment', async () => {
    const { config, state } = setup({ slack: { botName: 'env' } })
    await config.putWorkspace(savedChat)
    expect((await state()).slack).toEqual({ source: 'console', botName: 'saved' })
  })

  it('ignores an identity without secrets: the environment seeded it, then lost its tokens', async () => {
    const { config, state } = setup()
    await config.putWorkspace({ client: 'slack', botUserId: 'UOLD', botName: 'old' })
    expect(await state()).toMatchObject({ slack: null, next: 'slack' })
  })

  it('has the chat step complete with Telegram only', async () => {
    const { state } = setup({ telegram: true })
    expect(await state()).toEqual({ slack: null, telegram: true, provider: null, next: 'provider' })
  })

  it('misses the provider while the only one with a key is off', async () => {
    const { config, state } = setup({ telegram: true })
    await config.putProviderSettings({
      ...openai,
      access: { openai: { on: false, keyRef: 'provider/openai:1', keyHint: '7f2a' } },
    })
    expect(await state()).toMatchObject({ provider: null, next: 'provider' })
  })
})
