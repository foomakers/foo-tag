import { describe, it, expect } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { FakeAnthropicClient, isClassifyPrompt } from '../test-utils/index.js'
import { openTestDb } from '@learnn/storage-sqlite'

// r0-1: answer context is ordered by Slack event ts, not by registration order.
const verdict = JSON.stringify({ verdict: 'answerable', confidence: 'high' })

function setup() {
  const anthropic = new FakeAnthropicClient((p: string) => (isClassifyPrompt(p) ? verdict : 'ok'))
  const deps: MentionPipelineDeps = {
    config: makeTestConfig(),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(openTestDb()),
    anthropic,
    publisher: new FakeSlackPublisher(),
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
  }
  return { deps, anthropic }
}

const THREAD = '10.000001'
const mention = (ts: string, text: string, id: string) =>
  makeMentionEvent({ ts, threadTs: THREAD, text: `<@U_BOT> ${text}`, eventId: id })

const answerPrompts = (a: FakeAnthropicClient): string[] =>
  a.prompts.filter(p => !isClassifyPrompt(p))

describe('answer context follows Slack send order (r0-1)', () => {
  it('r1-g1-w1: a later-ts message handled earlier is never listed before the current earlier-ts message', async () => {
    const { deps, anthropic } = setup()
    await handleMention(deps, mention('10.000005', 'second', 'E5'))
    await handleMention(deps, mention('10.000002', 'first', 'E2'))
    const e2 = answerPrompts(anthropic)[1] as string
    const current = e2.indexOf('Current message')
    const later = e2.indexOf('second')
    expect(later === -1 || later > current).toBe(true)
  })

  it('r1-g1-c1: in-order arrival still lists the earlier message as earlier context', async () => {
    const { deps, anthropic } = setup()
    await handleMention(deps, mention('10.000002', 'first', 'E2'))
    await handleMention(deps, mention('10.000005', 'second', 'E5'))
    const e5 = answerPrompts(anthropic)[1] as string
    expect(e5.indexOf('first')).toBeGreaterThan(-1)
    expect(e5.indexOf('first')).toBeLessThan(e5.indexOf('Current message'))
  })
})
