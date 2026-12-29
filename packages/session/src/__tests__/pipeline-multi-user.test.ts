import { describe, it, expect } from 'vitest'
import {
  makeTestConfig,
  FakeConversationPublisher,
  makeChannelMessage,
  withChannels,
} from '@learnn/shared/test-utils'
import { openTestDb, SqliteInputStore } from '@learnn/storage-sqlite'
import { createLogger } from '@learnn/shared'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { scriptCoordinator, type FakeAnthropicClient } from '../test-utils/index.js'

const conv = { teamId: 'T1', channelId: 'C_FOO_TAG', threadTs: '10.000001' }

function setup() {
  const anthropic = scriptCoordinator({
    verdict: { verdict: 'answerable', confidence: 'high' },
    answer: 'ok',
  })
  const inputs = new SqliteInputStore(openTestDb())
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig()),
    allowlist: { isAllowed: () => true },
    inputs,
    anthropic,
    publisher: new FakeConversationPublisher(),
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
  }
  return { deps, anthropic, inputs }
}

const mention = (userId: string, ts: string, text: string, eventId: string) =>
  makeChannelMessage({ userId, ts, threadTs: '10.000001', text: `${text}`, eventId })

const answerPrompts = (a: FakeAnthropicClient): string[] =>
  a.prompts.filter(p => !p.includes('You are the triage step'))

describe('several people in one thread (AC-1, AC-5)', () => {
  it('presents every earlier input, in send order, tagged with its author', async () => {
    const { deps, anthropic } = setup()
    await handleMention(deps, mention('UA', '10.000001', 'from A', 'E1'))
    await handleMention(deps, mention('UB', '10.000002', 'from B', 'E2'))
    await handleMention(deps, mention('UC', '10.000003', 'from C', 'E3'))
    const last = answerPrompts(anthropic).at(-1) as string
    expect(last).toContain('- <@UA>: from A\n- <@UB>: from B')
    expect(last).toContain('Current message:\n<@UC>: from C')
  })

  it('orders an out-of-order delivery by event ts, not arrival', async () => {
    const { deps, anthropic } = setup()
    await handleMention(deps, mention('UB', '10.000005', 'second', 'E5'))
    await handleMention(deps, mention('UA', '10.000002', 'first', 'E2'))
    await handleMention(deps, mention('UC', '10.000009', 'third', 'E9'))
    const last = answerPrompts(anthropic).at(-1) as string
    expect(last.indexOf('first')).toBeLessThan(last.indexOf('second'))
  })
})

describe('input lifecycle through the session (AC-3, AC-4)', () => {
  it('a handled mention ends completed; a late one is a new pending input handled once', async () => {
    const { deps, inputs } = setup()
    await handleMention(deps, mention('UA', '10.000001', 'one', 'E1'))
    expect(await inputs.leaseConversation(conv)).toEqual([])
    expect(await inputs.pendingCount('C_FOO_TAG', conv.threadTs)).toBe(0)
    await inputs.register({ ...conv, eventId: 'E2', text: 'late', eventTs: '10.000002' })
    expect((await inputs.leaseConversation(conv)).map(i => i.eventId)).toEqual(['E2'])
  })

  it('a crash during the attachment notice leaves the input leased for one recovery', async () => {
    const { deps, inputs, anthropic } = setup()
    deps.publisher.publishInThread = () => Promise.reject(new Error('boom'))
    const event = { ...mention('UA', '10.000001', 'one', 'E1'), hasAttachments: true }
    await expect(handleMention(deps, event)).rejects.toThrow('boom')
    expect(anthropic.prompts).toEqual([])
    expect(await inputs.leaseConversation(conv)).toEqual([])
    expect(await inputs.recoverLeased()).toBe(1)
    expect((await inputs.leaseConversation(conv)).map(i => i.eventId)).toEqual(['E1'])
    expect(await inputs.leaseConversation(conv)).toEqual([])
  })

  it('keeps a failed post unprocessed without redelivering the input to the model', async () => {
    const { deps, inputs, anthropic } = setup()
    deps.publisher.publishInThread = () => Promise.reject(new Error('boom'))
    const event = mention('UA', '10.000001', 'one', 'E1')
    await expect(handleMention(deps, event)).rejects.toThrow('boom')
    expect(anthropic.prompts).toHaveLength(2)
    expect(await inputs.pendingCount(conv.channelId, conv.threadTs)).toBe(1)
    expect(await inputs.recoverLeased()).toBe(0)
    expect(await inputs.leaseConversation(conv)).toEqual([])
    expect(await inputs.edit({ ...conv, messageTs: event.ts, userId: 'UA' }, 'new')).toBe(
      'acted-on',
    )
  })
})
