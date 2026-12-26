import type { NetworkRules } from '@learnn/shared'
import { describe, expect, it } from 'vitest'
import { AnthropicManagedAgentsSdk } from './anthropic-managed-agents.js'
import { ManagedAgentsSessionError } from './sdk.js'

const network: NetworkRules = { level: 'allowlist', domains: ['github.com', '*.npmjs.org'] }
const networking = {
  type: 'limited',
  allowed_hosts: ['github.com', '*.npmjs.org'],
  allow_mcp_servers: true,
  allow_package_managers: false,
}
const environment = (applied: object, id: unknown = 'env_new') => ({
  ...{ id, type: 'environment' },
  config: { type: 'cloud', networking: applied },
})

function setup(answer: unknown = environment(networking), status = 200) {
  const calls: { url: string; method?: string | undefined; beta?: string; body: unknown }[] = []
  const sdk = new AnthropicManagedAgentsSdk({
    ...{ apiKey: 'k', agentId: 'agent_1', environmentId: 'env_configured' },
    baseUrl: 'https://ma.test',
    fetch: async (url, init) => {
      const beta = init?.headers?.['anthropic-beta']
      const body = JSON.parse(init?.body ?? 'null')
      calls.push({ url, method: init?.method, ...(beta && { beta }), body })
      return { ok: status < 400, status, json: async () => answer, body: null }
    },
  })
  return { sdk, calls }
}
const beta = 'managed-agents-2026-04-01'

describe('provisionEnvironment', () => {
  it('creates a cloud environment with explicit networking', async () => {
    const { sdk, calls } = setup()
    expect(await sdk.provisionEnvironment({ name: 'foo-tag e1', network })).toBe('env_new')
    const body = { name: 'foo-tag e1', config: { type: 'cloud', networking } }
    expect(calls).toEqual([{ url: 'https://ma.test/v1/environments', method: 'POST', beta, body }])
  })

  it('updates the one it is given', async () => {
    const { sdk, calls } = setup(environment(networking, 'env/1'))
    const request = { cloudId: 'env/1', name: 'foo-tag e1', network }
    expect(await sdk.provisionEnvironment(request)).toBe('env/1')
    expect(calls).toMatchObject([
      { url: 'https://ma.test/v1/environments/env%2F1', method: 'POST', beta },
    ])
    expect(calls[0]?.body).toMatchObject({ config: { type: 'cloud', networking } })
  })

  it('refuses confirmation for a different cloud environment', async () => {
    const { sdk } = setup(environment(networking, 'env_other'))
    await expect(
      sdk.provisionEnvironment({ cloudId: 'env_1', name: 'foo-tag e1', network }),
    ).rejects.toBeInstanceOf(ManagedAgentsSessionError)
  })

  it('accepts the hosts in any order', async () => {
    const reordered = { ...networking, allowed_hosts: ['*.npmjs.org', 'github.com'] }
    const { sdk } = setup(environment(reordered))
    expect(await sdk.provisionEnvironment({ name: 'n', network })).toBe('env_new')
  })

  it('accepts unrestricted networking for open', async () => {
    const { sdk } = setup(environment({ type: 'unrestricted' }))
    expect(await sdk.provisionEnvironment({ name: 'n', network: { level: 'open' } })).toBe(
      'env_new',
    )
  })

  it.each([
    ['another type', { type: 'unrestricted' }],
    ['a host more', { ...networking, allowed_hosts: [...networking.allowed_hosts, 'evil.com'] }],
    ['a host less', { ...networking, allowed_hosts: ['github.com'] }],
    ['package managers', { ...networking, allow_package_managers: true }],
    ['no networking', undefined],
  ])('refuses an answer with %s: the rules were not applied', async (_, applied) => {
    const { sdk } = setup(environment(applied as object))
    await expect(sdk.provisionEnvironment({ name: 'n', network })).rejects.toBeInstanceOf(
      ManagedAgentsSessionError,
    )
  })

  it.each([undefined, '', ' ', 7])('refuses an answer with the id %j', async id => {
    const { sdk } = setup({ ...environment(networking), id })
    await expect(sdk.provisionEnvironment({ name: 'n', network })).rejects.toBeInstanceOf(
      ManagedAgentsSessionError,
    )
  })

  it('fails when the API refuses', async () => {
    const { sdk } = setup({}, 400)
    await expect(sdk.provisionEnvironment({ name: 'n', network })).rejects.toMatchObject({
      reason: 400,
    })
  })
})

describe('openSession', () => {
  const opened = async (cloudId?: string) => {
    const { sdk, calls } = setup({ id: 's1' })
    await sdk.openSession({
      agent: { prompt: 'go', skills: [] },
      environment: { repo: 'o/r', commit: 'c', ...(cloudId && { cloudId }) },
    })
    return (calls[0]?.body as { environment_id: string }).environment_id
  }

  it('runs in the given cloud environment, else in the configured one', async () => {
    expect(await opened('env_7')).toBe('env_7')
    expect(await opened()).toBe('env_configured')
  })
})
