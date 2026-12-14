import { expect, it } from 'vitest'
import { AnthropicManagedAgentsSdk, ManagedAgentsSandboxProvider } from '@learnn/execution'
import { SandboxSkillExecutor } from '../skills/dispatch.js'

it('event-consumers returns completed with ABC through the sandbox skill executor', async () => {
  const frames = [
    {
      type: 'agent.message',
      content: [{ type: 'text', text: 'A' }, { type: 'redacted' }, { type: 'text', text: 'B' }],
    },
    { type: 'agent.message', content: [{ type: 'text', text: 'C' }] },
    { type: 'session.status_idle', stop_reason: { type: 'end_turn' }, stop_details: null },
  ]
  const body = frames
    .map((frame, i) => {
      const event = { ...frame, id: 'event-' + i, processed_at: '2026-12-11T00:00:00Z' }
      return 'data: ' + JSON.stringify(event) + '\n\n'
    })
    .join('')
  const sdk = new AnthropicManagedAgentsSdk({
    apiKey: 'fixture-key',
    agentId: 'agent_test',
    environmentId: 'env_test',
    fetch: async (url, init) => {
      if (init?.method === 'POST') return Response.json({ id: 'session-1' })
      if (url.includes('session.error')) return Response.json({ data: [], next_page: null })
      return new Response(body)
    },
  })
  const provider = new ManagedAgentsSandboxProvider({
    resolveMount: async () => ({ commit: 'abc', skills: ['recap'] }),
    sdk,
  })
  const executor = new SandboxSkillExecutor(provider)
  expect(
    await executor.run({
      channelId: 'C1',
      repo: 'org/repo',
      skill: 'recap',
      input: '',
      grants: { connectors: [], levels: [] },
    }),
  ).toMatchObject({ status: 'completed', output: 'ABC' })
})
