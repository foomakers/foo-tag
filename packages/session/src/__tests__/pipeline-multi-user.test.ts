import { describe, it, expect } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { scriptCoordinator, type FakeAnthropicClient } from '../test-utils/index.js'
import { openTestDb } from '@learnn/storage-sqlite'

const conv = { teamId: 'T1', channelId: 'C_LEARNN_TAG', threadTs: '10.000001' }

function setup() {
  const anthropic = scriptCoordinator({
    verdict: { verdict: 'answerable', confidence: 'high' },
    answer: 'ok',
  })
  const inputs = new SqliteInputStore(openTestDb())
  const deps: MentionPipelineDeps = {
    config: makeTestConfig(),
    allowlist: { isAllowed: () => true },
    inputs,
    anthropic,
    publisher: new FakeSlackPublisher(),
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
  }
  return { deps, anthropic, inputs }
}

const mention = (userId: string, ts: string, text: string, eventId: string) =>
  makeMentionEvent({ userId, ts, threadTs: '10.000001', text: `<@U_BOT> ${text}`, eventId })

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
    expect(inputs.leaseConversation(conv)).toEqual([])
    expect(inputs.pendingCount('C_LEARNN_TAG', conv.threadTs)).toBe(0)
    inputs.register({ ...conv, eventId: 'E2', text: 'late', eventTs: '10.000002' })
    expect(inputs.leaseConversation(conv).map(i => i.eventId)).toEqual(['E2'])
  })

  it('a crash during the attachment notice leaves the input leased for one recovery', async () => {
    const { deps, inputs, anthropic } = setup()
    deps.publisher.publishInThread = () => Promise.reject(new Error('boom'))
    const event = { ...mention('UA', '10.000001', 'one', 'E1'), hasAttachments: true }
    await expect(handleMention(deps, event)).rejects.toThrow('boom')
    expect(anthropic.prompts).toEqual([])
    expect(inputs.leaseConversation(conv)).toEqual([])
    expect(inputs.recoverLeased()).toBe(1)
    expect(inputs.leaseConversation(conv).map(i => i.eventId)).toEqual(['E1'])
    expect(inputs.leaseConversation(conv)).toEqual([])
  })

  it('keeps a failed post unprocessed without redelivering the input to the model', async () => {
    const { deps, inputs, anthropic } = setup()
    deps.publisher.publishInThread = () => Promise.reject(new Error('boom'))
    const event = mention('UA', '10.000001', 'one', 'E1')
    await expect(handleMention(deps, event)).rejects.toThrow('boom')
    expect(anthropic.prompts).toHaveLength(2)
    expect(inputs.pendingCount(conv.channelId, conv.threadTs)).toBe(1)
    expect(inputs.recoverLeased()).toBe(0)
    expect(inputs.leaseConversation(conv)).toEqual([])
    expect(inputs.edit({ ...conv, messageTs: event.ts, userId: 'UA' }, 'new')).toBe('acted-on')
  })
})
