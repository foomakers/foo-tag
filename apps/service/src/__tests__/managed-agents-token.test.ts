import { afterEach, describe, expect, it } from 'vitest'
import type { AppConfig } from '@learnn/shared'
import { managedAgentsSdk } from '../sandbox.js'

const config = {
  anthropic: { apiKey: 'anthropic-key' },
  github: { token: 'service-token' },
  slack: { botToken: 'xoxb', appToken: 'xapp', signingSecret: 'signing' },
} as AppConfig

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
})
