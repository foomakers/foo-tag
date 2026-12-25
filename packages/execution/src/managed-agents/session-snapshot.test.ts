import { describe, expect, it } from 'vitest'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import { FakeManagedAgentsSdk } from '../test-utils/index.js'
import { AnthropicManagedAgentsSdk } from './anthropic-managed-agents.js'
import { ManagedAgentsSandboxProvider, type Continuation } from './provider.js'

const snapshot: SandboxSnapshot = {
  environmentId: 'e1',
  agent: 'managed-agents',
  provider: 'anthropic',
  model: 'claude-x',
  effort: 'high',
  setupScript: 'pnpm install',
  variables: [{ name: 'GREETING', value: "it's on" }],
}
const request = { channelId: 'C1', repo: 'o/r', prompt: 'fix it' }

async function openedAgent(agent: Partial<{ model: object; tools: [] }>) {
  const bodies: Record<string, unknown>[] = []
  const sdk = new AnthropicManagedAgentsSdk({
    apiKey: 'k',
    agentId: 'agent_1',
    environmentId: 'env_1',
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(init?.body ?? '{}'))
      return { ok: true, status: 200, json: async () => ({ id: 's1' }), body: null }
    },
  })
  await sdk.openSession({
    agent: { prompt: 'go', skills: [], ...agent } as never,
    environment: { repo: 'o/r', commit: 'c' },
  })
  return bodies[0]?.['agent']
}

describe('session request', () => {
  it('overrides model and effort of the agent, only when given', async () => {
    const model = { id: 'claude-x', effort: 'high' }
    expect(await openedAgent({ model })).toEqual({
      type: 'agent_with_overrides',
      id: 'agent_1',
      model,
    })
    expect(await openedAgent({})).toBe('agent_1')
  })
})

const continuation: Continuation = { shouldYield: () => false, save: async () => {} }

describe.each([
  ['live', {}],
  ['continuation', { continuation }],
])('a job with a snapshot (%s)', (_mode, over) => {
  const setup = () => {
    const sdk = new FakeManagedAgentsSdk()
    const prompts: string[] = []
    const send = sdk.sendEvent.bind(sdk)
    sdk.sendEvent = async (id, text) => {
      prompts.push(text)
      await send(id, text)
    }
    const startTurn = async (id: string, prompt: string) => {
      prompts.push(prompt)
      return sdk.events(id)
    }
    const provider = new ManagedAgentsSandboxProvider({
      sdk: Object.assign(sdk, { startTurn }),
      resolveMount: async () => ({ commit: 'c', skills: [] }),
      ...over,
    })
    return { sdk, prompts, provider }
  }

  it('opens the session with its model and effort, and sets the workspace up first', async () => {
    const { sdk, prompts, provider } = setup()
    await provider.startJob({ ...request, snapshot })
    expect(sdk.opened[0]?.agent.model).toEqual({ id: 'claude-x', effort: 'high' })
    const [prompt = ''] = prompts
    expect(prompt).toContain("export GREETING='it'\\''s on'\npnpm install")
    expect(prompt.indexOf('pnpm install')).toBeLessThan(prompt.indexOf('fix it'))
  })

  it('leaves the effort to the model and the prompt alone when neither is set', async () => {
    const { sdk, prompts, provider } = setup()
    const rest = { ...snapshot }
    delete rest.effort
    await provider.startJob({
      ...request,
      snapshot: { ...rest, setupScript: ' ', variables: [] },
    })
    expect(sdk.opened[0]?.agent.model).toEqual({ id: 'claude-x' })
    expect(prompts).toEqual(['fix it'])
  })

  it('without a snapshot opens the configured agent as it is', async () => {
    const { sdk, prompts, provider } = setup()
    await provider.startJob(request)
    expect(sdk.opened[0]?.agent).not.toHaveProperty('model')
    expect(prompts).toEqual(['fix it'])
  })
})
