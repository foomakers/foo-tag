import { describe, expect, it } from 'vitest'
import type { ConfigStore, StoragePorts } from '@learnn/shared'
import { createBootstrap, PARAMETER_ENV } from '../bootstrap.js'

const secrets = {
  SLACK_BOT_TOKEN: 'xoxb-1',
  SLACK_APP_TOKEN: 'xapp-1',
  SLACK_SIGNING_SECRET: 'sign',
  SLACK_BOT_USER_ID: 'UBOT',
  SLACK_BOT_NAME: 'tag',
  ANTHROPIC_API_KEY: 'sk-1',
  ANTHROPIC_MODEL: 'claude-x',
  LEARNN_TAG_CHANNEL_ID: 'C1',
  LEARNN_TAG_REPO: 'o/r',
  LEARNN_TAG_ALLOWLIST: 'U1',
  LEARNN_TAG_ADMINS: 'U1',
}

function fixture(value: string | null = JSON.stringify(secrets), seed?: boolean) {
  const reads: string[] = []
  const puts: string[] = []
  const config = {
    putWorkspace: async (w: { client: string }) => void puts.push(`ws:${w.client}`),
    putBinding: async (b: { channelId: string }) => void puts.push(`ch:${b.channelId}`),
  } as unknown as ConfigStore
  const opened: Record<string, string | undefined>[] = []
  const bootstrap = createBootstrap({
    env: { [PARAMETER_ENV]: '/p/env', DYNAMODB_TABLE: 't' },
    seed,
    secrets: {
      read: async name => {
        reads.push(name)
        return value ?? undefined
      },
    },
    openPorts: async env => {
      opened.push(env)
      return { config } as unknown as StoragePorts
    },
  })
  return { bootstrap, reads, puts, opened }
}

describe('lambda bootstrap', () => {
  it('reads the parameter once, seeds config, and reuses the result', async () => {
    const f = fixture()
    const first = await f.bootstrap()
    expect(await f.bootstrap()).toBe(first)
    expect(f.reads).toEqual(['/p/env'])
    expect(f.puts).toEqual(['ws:slack', 'ch:C1'])
    expect(first.config.slack?.signingSecret).toBe('sign')
  })

  it('does not write when seed is false', async () => {
    const f = fixture(undefined, false)
    await f.bootstrap()
    expect(f.puts).toEqual([])
  })

  it('shares one in-flight init between concurrent callers', async () => {
    const f = fixture()
    await Promise.all([f.bootstrap(), f.bootstrap()])
    expect(f.reads).toHaveLength(1)
  })

  it('hands the secrets to the storage opener beside the table env', async () => {
    const f = fixture()
    await f.bootstrap()
    expect(f.opened[0]?.['DYNAMODB_TABLE']).toBe('t')
  })

  it('fails fast on a missing parameter, naming it, and retries on the next call', async () => {
    const f = fixture(null)
    await expect(f.bootstrap()).rejects.toThrow('SSM parameter "/p/env" not found')
    await expect(f.bootstrap()).rejects.toThrow('not found')
    expect(f.reads).toHaveLength(2)
  })

  it('rejects a parameter that is not a JSON object of strings', async () => {
    await expect(fixture('nope').bootstrap()).rejects.toThrow('JSON object')
    await expect(fixture('{"A":1}').bootstrap()).rejects.toThrow('JSON object')
  })

  it('requires the parameter name in the environment', async () => {
    const bootstrap = createBootstrap({
      env: {},
      secrets: { read: async () => '{}' },
      openPorts: async () => ({}) as StoragePorts,
    })
    await expect(bootstrap()).rejects.toThrow(PARAMETER_ENV)
  })
})
