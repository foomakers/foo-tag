import { describe, expect, it } from 'vitest'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { openTestDb, makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { SqliteInputStore, renderMemoryProposal } from '@learnn/collaboration'
import {
  MemoryProposals,
  ManagedAgentsSandboxProvider,
  AnthropicManagedAgentsSdk,
  loadSkills,
} from '@learnn/execution'
import { InMemoryCloneSkillReader } from '@learnn/execution/test-utils'
import { RealAnthropicClient } from '../coordinator.js'
import { SandboxSkillExecutor } from '../skills/dispatch.js'
import { handleMention } from '../pipeline.js'

const input = { target: 'AGENTS.md', change: 'Store dates in UTC', authorId: 'impostor' }
function setup(
  fetch: typeof globalThis.fetch = async () => {
    throw new Error('Unexpected coordinator request')
  },
) {
  const publisher = new FakeSlackPublisher()
  return {
    publisher,
    memory: new MemoryProposals(publisher, renderMemoryProposal),
    anthropic: new RealAnthropicClient('test-key', 'model', fetch),
    config: makeTestConfig(),
    inputs: new SqliteInputStore(openTestDb()),
    backlog: new FakeGitHubBacklogApi(),
    logger: createLogger('silent'),
  }
}

describe('repository memory tool surfaces', () => {
  it.each([true, false])(
    'coordinator broadcasts only on an explicit tool call (called=%s)',
    async called => {
      const text = (value: string) => ({ type: 'text', text: value })
      const payloads: { tools?: unknown }[] = []
      const deps = setup(async (_url, init) => {
        payloads.push(JSON.parse(String(init?.body)))
        const content =
          payloads.length === 1
            ? [text('{"verdict":"answerable","confidence":"high"}')]
            : called
              ? [{ type: 'tool_use', name: 'propose_memory', input, id: '1' }]
              : [text('A normal answer')]
        return Response.json({ content })
      })
      await handleMention(deps, makeMentionEvent({ threadTs: '123.000001' }))
      expect(payloads[0].tools).toBeUndefined()
      expect(payloads[1].tools).toEqual([expect.objectContaining({ name: 'propose_memory' })])
      const proposals = deps.publisher.replies.filter(r => r.broadcast)
      expect(proposals).toHaveLength(called ? 1 : 0)
      if (called) expect(proposals[0]?.text).toContain('<@U_HUMAN>')
      else expect(deps.publisher.replies.map(r => r.text)).toEqual(['A normal answer'])
    },
  )

  it('executes a managed skill tool call in the originating thread and sends its result back', async () => {
    const event = {
      type: 'agent.custom_tool_use',
      id: 'tool-1',
      name: 'propose_memory',
      input,
      evaluated_permission: 'allow',
    }
    const bodies: Record<string, unknown>[] = []
    const sdk = new AnthropicManagedAgentsSdk({
      apiKey: 'service-secret',
      fetch: async (_url, init) => {
        if (init?.body) bodies.push(JSON.parse(init.body))
        const body = (async function* () {
          for (const raw of [
            event,
            { type: 'session.output', text: 'Done' },
            { type: 'session.completed' },
          ]) {
            yield new TextEncoder().encode('data: ' + JSON.stringify(raw) + '\n\n')
          }
        })()
        return { ok: true, status: 200, json: async () => ({ id: 'session-1' }), body }
      },
    })
    const skills = await loadSkills(
      new InMemoryCloneSkillReader({
        '.agents/skills': { recap: '---\nname: recap\ndescription: Recap\n---\nbody' },
      }),
    )
    const executor = new SandboxSkillExecutor(
      new ManagedAgentsSandboxProvider({
        sdk,
        resolveMount: async () => ({ commit: 'abc', skills: ['recap'] }),
      }),
    )
    const deps = setup()
    await handleMention(
      { ...deps, commands: { skills, executor } },
      makeMentionEvent({ text: '<@U_BOT> run recap:', threadTs: '123.000001' }),
    )
    expect(bodies[0]).toMatchObject({
      agent: { tools: [{ type: 'custom', name: 'propose_memory' }] },
    })
    expect(JSON.stringify(bodies[0])).not.toContain('service-secret')
    expect(bodies).toContainEqual({
      events: [
        {
          type: 'user.custom_tool_result',
          custom_tool_use_id: 'tool-1',
          content: [{ type: 'text', text: 'posted' }],
        },
      ],
    })
    expect(deps.publisher.replies.filter(r => r.broadcast)).toEqual([
      {
        channelId: 'C_LEARNN_TAG',
        threadTs: '123.000001',
        broadcast: true,
        text: expect.stringContaining('<@U_HUMAN>'),
      },
    ])
  })
})
