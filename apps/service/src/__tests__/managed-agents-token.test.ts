import { afterEach, describe, expect, it } from 'vitest'
import type { InstallationTokenProvider } from '@learnn/connectors'
import type { AppConfig } from '@learnn/shared'
import { managedAgentsSdk } from '../sandbox.js'

const config = {
  anthropic: { apiKey: 'anthropic-key' },
  github: { token: 'service-token' },
  slack: { botToken: 'xoxb', appToken: 'xapp', signingSecret: 'signing' },
} as AppConfig
const appConfig = { ...config, github: { app: { id: '123', privateKey: 'fixture' } } }

const env = { ...process.env }
afterEach(() => {
  process.env = { ...env }
})

describe('managed agents session', () => {
  it('mounts the repository with the dedicated read token', async () => {
    process.env['ANTHROPIC_AGENT_ID'] = 'agent'
    process.env['ANTHROPIC_ENVIRONMENT_ID'] = 'environment'
    process.env['ANTHROPIC_GITHUB_READ_TOKEN'] = 'read-token'
    const bodies: string[] = []
    const sdk = managedAgentsSdk(config, async (_url, init) => {
      bodies.push(String(init?.body))
      return new Response(JSON.stringify({ id: 'session' }))
    })

    await sdk.openSession({
      agent: { prompt: 'run', skills: [] },
      environment: { repo: 'owner/name', commit: 'abc' },
    })

    expect(bodies.join()).toContain('"authorization_token":"read-token"')
  })

  it('resolves a mount-only App grant for each session in the repository being mounted', async () => {
    process.env['ANTHROPIC_AGENT_ID'] = 'agent'
    process.env['ANTHROPIC_ENVIRONMENT_ID'] = 'environment'
    process.env['ANTHROPIC_GITHUB_READ_TOKEN'] = 'legacy-mount'
    const calls: Parameters<InstallationTokenProvider['token']>[] = []
    const bodies: unknown[] = []
    const sdk = managedAgentsSdk(
      appConfig,
      async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)).resources[0])
        return Response.json({ id: 'session' })
      },
      {
        token: async (...args) => {
          calls.push(args)
          return { ok: true, value: 'mount-' + calls.length }
        },
      },
    )
    for (const repo of ['org/alpha', 'org/beta', 'org/alpha']) {
      await sdk.openSession({
        agent: { prompt: 'run', skills: [] },
        environment: { repo, commit: 'abc' },
      })
    }

    expect(calls).toEqual([
      [{ owner: 'org', name: 'alpha' }, 'mount'],
      [{ owner: 'org', name: 'beta' }, 'mount'],
      [{ owner: 'org', name: 'alpha' }, 'mount'],
    ])
    expect(bodies).toMatchObject([
      { url: 'https://github.com/org/alpha', authorization_token: 'mount-1' },
      { url: 'https://github.com/org/beta', authorization_token: 'mount-2' },
      { url: 'https://github.com/org/alpha', authorization_token: 'mount-3' },
    ])
  })

  it('stops before opening an Anthropic session without a mount grant in App mode', async () => {
    process.env['ANTHROPIC_AGENT_ID'] = 'agent'
    process.env['ANTHROPIC_ENVIRONMENT_ID'] = 'environment'
    process.env['ANTHROPIC_GITHUB_READ_TOKEN'] = 'legacy-mount'
    const sent: string[] = []
    const sdk = managedAgentsSdk(
      appConfig,
      async url => {
        sent.push(String(url))
        return Response.json({ id: 'session' })
      },
      {
        token: async () => ({ ok: false, reason: 'unavailable' }),
      },
    )

    await expect(
      sdk.openSession({
        agent: { prompt: 'run', skills: [] },
        environment: { repo: 'org/alpha', commit: 'abc' },
      }),
    ).rejects.toThrow()
    expect(sent).toEqual([])
  })
})
