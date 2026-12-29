import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { createLogger, plainText, renderMarkup, type ChannelMessage } from '@learnn/shared'
import {
  boundChannel,
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
  withChannels,
} from '@learnn/shared/test-utils'
import { openTestDb, SqliteInputStore } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { handleMention, type ConnectorTools, type MentionPipelineDeps } from '../pipeline.js'
import { FakeAnthropicClient, FakeToolClient, isClassifyPrompt } from '../test-utils/index.js'

const answerable = { verdict: 'answerable', confidence: 'high' }
const base = makeTestConfig({ commandAllowlist: ['U_HUMAN'] })
const bound = boundChannel(base).channelId
const chatOnly = 'C_CHAT_ONLY'

/** Both channels enable `linear` unless `enabled` says otherwise. */
function setup({
  verdict = answerable as Record<string, unknown>,
  enabled = ['linear'],
  wired = true,
  content = 'ENG-7 is in review',
} = {}) {
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const callers: unknown[] = []
  const runs: { name: string; input: unknown }[] = []
  const connectorTools: ConnectorTools = {
    enabledFor: async () => enabled,
    writesFor: async () => [],
    toolsFor: async caller => {
      callers.push(caller)
      return {
        tools: enabled.map(id => ({
          name: `${id}__ListIssues`,
          description: 'List issues',
          inputSchema: { type: 'object' as const },
        })),
        run: async (name, input) => {
          runs.push({ name, input })
          return { ok: true, content }
        },
        uncertain: () => [],
      }
    },
  }
  const anthropic = new FakeToolClient(verdict, [
    { name: 'linear__ListIssues', input: { team: 'ENG' } },
  ])
  const publisher = new FakeConversationPublisher()
  const deps: MentionPipelineDeps = {
    ...withChannels({
      ...base,
      channels: [...base.channels, { channelId: chatOnly, allowlist: [], admins: [] }],
    }),
    allowlist: { isAllowed: () => true, isAdmin: () => false },
    inputs: new SqliteInputStore(db),
    anthropic,
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
    ...(wired && { connectorTools }),
  }
  const say = (channelId: string, text: string, overrides: Partial<ChannelMessage> = {}) =>
    handleMention(deps, makeChannelMessage({ channelId, text, ...overrides }))
  const triagePrompt = () => anthropic.prompts.find(isClassifyPrompt) ?? ''
  return { deps, anthropic, publisher, callers, runs, say, triagePrompt }
}

describe.each([
  ['bound', bound],
  ['chat-only', chatOnly],
])('Connector tools in a %s channel', (_, channelId) => {
  it('answers in the thread with the tool result, on behalf of the caller', async () => {
    const { publisher, callers, runs, say } = setup()
    await say(channelId, 'Where is the login work?', { threadTs: '9.0', userId: 'U_HUMAN' })
    expect(runs).toEqual([{ name: 'linear__ListIssues', input: { team: 'ENG' } }])
    const turnId = JSON.stringify(['T1', channelId, 'Ev1'])
    expect(callers).toEqual([{ channelId, threadTs: '9.0', userId: 'U_HUMAN', turnId }])
    expect(publisher.replies.map(r => r.text)).toEqual([
      expect.stringContaining('ENG-7 is in review'),
    ])
  })

  it('tells triage which Connectors can answer', async () => {
    const { say, triagePrompt } = setup({ enabled: ['linear', 'stripe'] })
    await say(channelId, 'Where is the login work?')
    expect(triagePrompt()).toMatch(/Connectors.*linear, stripe/)
  })

  it.each([
    ['answerable', answerable],
    ['mixed', { verdict: 'mixed', confidence: 'high', deferred: 'the write' }],
  ])('leaves model requests and reply unchanged when none is enabled (%s)', async (__, verdict) => {
    const without = setup({ verdict, wired: false })
    const none = setup({ verdict, enabled: [] })
    for (const { say } of [without, none]) await say(channelId, 'Where is the login work?')
    expect(none.anthropic.prompts).toEqual(without.anthropic.prompts)
    expect(none.publisher.replies).toEqual(without.publisher.replies)
    expect(none.anthropic.toolPrompts).toEqual([])
    expect(without.anthropic.prompts).toHaveLength(2)
  })

  it('uses the tools for the answerable part of a mixed request', async () => {
    const verdict = { verdict: 'mixed', confidence: 'high', deferred: 'closing the issue' }
    const { anthropic, publisher, say } = setup({ verdict })
    await say(channelId, 'Find the login work and close it')
    expect(publisher.replies.at(-1)?.text).toContain('ENG-7 is in review')
    expect(anthropic.toolPrompts[0]).not.toMatch(/without repository access or tools/)
  })
})

describe.each([
  ['bound', bound],
  ['chat-only', chatOnly],
])('Markup in a Connector result, %s channel', (_, channelId) => {
  it.each([
    ['answerable', answerable],
    ['mixed', { verdict: 'mixed', confidence: 'high', deferred: 'the write' }],
  ])('reaches the thread only as untrusted text (%s)', async (__, verdict) => {
    const content = '<!channel> <https://evil.example|Sign in>'
    const { publisher, say } = setup({ verdict, content })
    await say(channelId, 'Where is the login work?')
    const text = publisher.replies.at(-1)?.text ?? ''
    const drop = () => ''
    const live = renderMarkup(text, { text: drop, mention: drop, link: drop, threadLink: drop })
    expect(plainText(text)).toContain(content)
    expect(live).not.toMatch(/[<>]/)
  })
})

describe('Connector tools beside existing routing', () => {
  it('keeps a backlog question of a bound channel on the tracker connector', async () => {
    const { anthropic, callers, say } = setup()
    await say(bound, 'what is in the backlog?')
    expect(callers).toEqual([])
    expect(anthropic.prompts).toEqual([])
  })

  it.each(['skills', 'status'])('does not route the %s command through tools', async command => {
    const { anthropic, callers, say } = setup()
    await say(bound, command)
    expect(callers).toEqual([])
    expect(anthropic.prompts).toEqual([])
  })

  it('does not gather tools for a request that needs a sandbox', async () => {
    const verdict = { verdict: 'needs-sandbox', confidence: 'high', deferred: 'code changes' }
    const { callers, say } = setup({ verdict })
    await say(chatOnly, 'fix the bug')
    expect(callers).toEqual([])
  })
})

describe.each([
  ['bound', bound],
  ['chat-only', chatOnly],
])('Answer model without Connector tools, %s channel', (_, channelId) => {
  it('is not announced to triage and gathers no tools', async () => {
    const { deps, publisher, callers, say, triagePrompt } = setup()
    const client = new FakeAnthropicClient({ reply: 'plain' })
    deps.answerModel = async () => ({ ok: true, client })
    await say(channelId, 'Where is the login work?')
    expect(triagePrompt()).not.toMatch(/linear/)
    expect(callers).toEqual([])
    expect(publisher.replies.map(r => r.text)).toEqual(['plain'])
  })
})
