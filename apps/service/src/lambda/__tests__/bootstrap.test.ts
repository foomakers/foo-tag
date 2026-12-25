import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { FakeQuestionPublisher } from '@learnn/shared/test-utils'
import { recordingLogger, RecordingPublisher } from '@learnn/session/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { compose } from '../../compose.js'
import { managedAgentsSdk } from '../../sandbox.js'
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
  FOO_TAG_CHANNEL_ID: 'C1',
  FOO_TAG_REPO: 'o/r',
  FOO_TAG_ALLOWLIST: 'U1',
  FOO_TAG_ADMINS: 'U1',
}

function fixture(value: string | null = JSON.stringify(secrets), seed?: boolean) {
  const reads: string[] = []
  const puts: string[] = []
  const config = {
    seedWorkspace: async (w: { client: string }) => void puts.push(`ws:${w.client}`),
    addBinding: async (b: { channelId: string }) => puts.push(`ch:${b.channelId}`) > 0,
    seedProviderSettings: async () => {},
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

  it('reads Connector keys by name from the merged SSM secrets', async () => {
    const connector = { id: 'linear', preset: 'linear', keyRef: 'LINEAR_MCP_KEY' }
    const f = fixture(
      JSON.stringify({
        ...secrets,
        FOO_TAG_CONNECTORS: JSON.stringify([connector]),
        LINEAR_MCP_KEY: 'lin-1',
      }),
      false,
    )
    const { config, env } = await f.bootstrap()
    expect(config.connectors).toEqual([connector])
    expect(env['LINEAR_MCP_KEY']).toBe('lin-1')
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

it('seeds the provider settings from the environment', async () => {
  const stored: unknown[] = []
  const config = {
    seedWorkspace: async () => {},
    addBinding: async () => true,
    seedProviderSettings: async (s: unknown) => void stored.push(s),
  } as unknown as ConfigStore
  const providers = {
    models: [{ id: 'gpt-x', provider: 'openai', inputLimit: 1000 }],
    defaultModel: 'gpt-x',
  }
  const bootstrap = createBootstrap({
    env: { [PARAMETER_ENV]: '/p/env', DYNAMODB_TABLE: 't' },
    secrets: {
      read: async () =>
        JSON.stringify({
          ...secrets,
          OPENAI_API_KEY: 'sk-o',
          FOO_TAG_PROVIDERS: JSON.stringify(providers),
        }),
    },
    openPorts: async () => ({ config }) as unknown as StoragePorts,
  })
  await bootstrap()
  expect(stored).toEqual([providers])
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('R179-08 restores the worker mount and issue write from the legacy SecureString', async () => {
  vi.stubEnv('GITHUB_ISSUES_WRITE_TOKEN', undefined)
  vi.stubEnv('ANTHROPIC_GITHUB_READ_TOKEN', undefined)
  vi.stubEnv('SANDBOX_PROVIDER', 'managed-agents')
  vi.stubEnv('ANTHROPIC_AGENT_ID', 'agent')
  vi.stubEnv('ANTHROPIC_ENVIRONMENT_ID', 'environment')
  const { config } = await fixture(
    JSON.stringify({
      ...secrets,
      GITHUB_TOKEN: 'ssm-legacy-read',
      GITHUB_ISSUES_WRITE_TOKEN: 'ssm-legacy-write',
      ANTHROPIC_GITHUB_READ_TOKEN: 'ssm-legacy-mount',
    }),
  ).bootstrap()
  const resources: unknown[] = []
  const sdk = managedAgentsSdk(config, async (_url, init) => {
    resources.push(JSON.parse(String(init?.body)).resources[0])
    return Response.json({ id: 'session' })
  })
  await sdk.openSession({
    agent: { prompt: 'run', skills: [] },
    environment: { repo: 'o/r', commit: 'a'.repeat(40) },
  })
  expect.soft(config.github.token).toBe('ssm-legacy-read')
  expect.soft(resources).toMatchObject([{ authorization_token: 'ssm-legacy-mount' }])

  const url = 'https://github.com/o/r/issues/5'
  const writes: [string, string | null][] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    writes.push([request.method, request.headers.get('authorization')])
    return Response.json({
      number: 5,
      html_url: url,
      state: 'open',
      body: request.method === 'PATCH' ? 'body' : 'old',
    })
  })
  const db = openTestDb()
  onTestFinished(() => {
    db.close()
  })
  const publisher = new RecordingPublisher()
  const core = await compose(
    config,
    recordingLogger().logger,
    {
      publisher: Object.assign(new FakeQuestionPublisher(), {
        addReaction: vi.fn(),
        publishInThread: publisher.publishInThread.bind(publisher),
      }),
      progress: recordingProgress().progress,
    },
    {
      checkout: async () => ({
        commit: 'a'.repeat(40),
        skills: { runnable: [], errors: [] },
        githubTracker: true,
        adoption: '## Project Management\n\n- GitHub Projects is adopted for project management.',
      }),
      storage: () => ({ ports: sqlitePorts(db), dataDir: '/tmp' }),
      recovery: false,
    },
  )
  await core.runtimeFor('C1').publishSkill!(
    { channelId: 'C1', repo: 'o/r', threadTs: '1.0', userId: 'U1' },
    {
      channelId: 'C1',
      repo: 'o/r',
      skill: 'refine',
      input: '#5',
      grants: { connectors: ['github'], levels: ['write'] },
    },
    'rollback-run',
    JSON.stringify({ summary: 'Refined #5', refinedBody: 'body' }),
  )
  expect(writes).toEqual([
    ['GET', 'Bearer ssm-legacy-write'],
    ['PATCH', 'Bearer ssm-legacy-write'],
  ])
  expect(publisher.replies.at(-1)?.text).toContain(url)
})
