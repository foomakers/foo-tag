import { expect, it } from 'vitest'
import { FakeManagedAgentsSdk } from '../test-utils/index.js'
import type { PluginSkill } from '../repository-workspace/skill-validator.js'
import type { StartJobRequest } from '../sandbox-provider.js'
import { AnthropicManagedAgentsSdk, type FetchInit } from './anthropic-managed-agents.js'
import { ManagedAgentsSandboxProvider } from './provider.js'

const plugin = (name: string, version?: string): PluginSkill => ({
  ...{ repo: 'acme/skills', commit: 'a'.repeat(40), plugin: 'flow', name, dir: `p/skills/${name}` },
  ...(version && { managed: { skillId: `id-${name}`, version } }),
})
const request: StartJobRequest = { channelId: 'C1', repo: 'o/r', prompt: 'go' }

function setup(plugins: PluginSkill[], continuation = false) {
  const sdk = new FakeManagedAgentsSdk()
  const seen: unknown[] = []
  const leftOut: string[][] = []
  const provider = new ManagedAgentsSandboxProvider({
    sdk,
    resolveMount: async (repo, start) => {
      seen.push([repo, start?.channelId])
      return { commit: 'c0ffee', skills: ['own'], plugins }
    },
    onLeftOut: async (_, skills) => void leftOut.push(skills.map(s => s.name)),
    ...(continuation && { continuation: { shouldYield: () => false, save: async () => {} } }),
  })
  return { sdk, provider, leftOut, seen }
}

it.each([false, true])(
  'lists the pinned version of each plugin skill (continuation %s)',
  async c => {
    const { sdk, provider, leftOut, seen } = setup(
      [plugin('a', 'skver_1'), plugin('b', 'skver_2')],
      c,
    )
    await provider.startJob(request)
    expect(sdk.opened[0]?.agent.pluginSkills).toEqual([
      { skillId: 'id-a', version: 'skver_1' },
      { skillId: 'id-b', version: 'skver_2' },
    ])
    expect(seen).toEqual([['o/r', 'C1']])
    expect(leftOut).toEqual([])
  },
)

it('starts without a skill that has no version, and names it', async () => {
  const { sdk, provider, leftOut } = setup([plugin('a', 'skver_1'), plugin('flagged')])
  await provider.startJob({ ...request, pluginSkill: 'a' })
  expect(sdk.opened[0]?.agent.pluginSkills).toHaveLength(1)
  expect(leftOut).toEqual([['flagged']])
})

it.each(['flagged', 'switched-off'])(
  'opens nothing to run %s: the agent would not have it',
  async name => {
    const { sdk, provider } = setup([plugin('flagged')])
    await expect(provider.startJob({ ...request, pluginSkill: name })).rejects.toThrow(
      'Plugin skill',
    )
    expect(sdk.opened).toEqual([])
  },
)

it('sends explicit versions in the session override, and no override without plugins', async () => {
  const bodies: { agent: unknown }[] = []
  const sdk = new AnthropicManagedAgentsSdk({
    ...{ apiKey: 'k', agentId: 'agent_1', environmentId: 'env_1' },
    fetch: async (_url: string, init?: FetchInit) => {
      bodies.push(JSON.parse(String(init?.body)))
      return { ok: true, status: 200, json: async () => ({ id: 's1' }), body: null }
    },
  })
  const agent = { prompt: 'go', skills: ['own'] }
  const environment = { repo: 'o/r', commit: 'c0ffee' }
  const pluginSkills = [{ skillId: 'skill_1', version: 'skver_1' }]
  await sdk.openSession({ agent: { ...agent, pluginSkills }, environment })
  await sdk.openSession({ agent, environment })
  expect(bodies.map(b => b.agent)).toEqual([
    {
      type: 'agent_with_overrides',
      id: 'agent_1',
      skills: [{ type: 'custom', skill_id: 'skill_1', version: 'skver_1' }],
    },
    'agent_1',
  ])
})
