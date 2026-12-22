import { describe, it, expect } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { FakeAnthropicClient, isClassifyPrompt } from '../test-utils/index.js'
import { openTestDb } from '@learnn/storage-sqlite'

// r0-1 control: an input registered in the same thread while a mention's triage call is
// pending must not appear in that mention's answer context (only PRIOR inputs).
const verdict = JSON.stringify({ verdict: 'answerable', confidence: 'high' })

function setup(onClassify?: (deps: MentionPipelineDeps) => void) {
  const holder: { deps?: MentionPipelineDeps } = {}
  const anthropic = new FakeAnthropicClient((prompt: string) => {
    if (isClassifyPrompt(prompt)) {
      if (prompt.includes('follow one') && holder.deps) onClassify?.(holder.deps)
      return verdict
    }
    return 'ok'
  })
  const deps: MentionPipelineDeps = {
    config: makeTestConfig(),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(openTestDb()),
    anthropic,
    publisher: new FakeSlackPublisher(),
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
  }
  holder.deps = deps
  return { deps, anthropic }
}

const mention = (ts: string, threadTs: string | undefined, text: string, id: string) =>
  makeMentionEvent({ ts, threadTs, text: `<@U_BOT> ${text}`, eventId: id })

const answerPrompts = (a: FakeAnthropicClient): string[] =>
  a.prompts.filter(p => !isClassifyPrompt(p))

describe('answer context keeps prior inputs (r0-1 control)', () => {
  it('r1-g1-c1: with no concurrent registration the earlier input is still included', async () => {
    const { deps, anthropic } = setup()
    await handleMention(deps, mention('8.1', undefined, 'root q', 'E1'))
    await handleMention(deps, mention('8.2', '8.1', 'follow one', 'E2'))
    const second = answerPrompts(anthropic)[1] as string
    expect(second).toContain('<@U_HUMAN>: root q')
    expect(second).toContain('follow one')
  })
})
