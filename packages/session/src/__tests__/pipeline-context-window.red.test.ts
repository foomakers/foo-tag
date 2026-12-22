import { describe, it, expect } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention, CONTEXT_LIMIT, type MentionPipelineDeps } from '../pipeline.js'
import { FakeAnthropicClient, isClassifyPrompt } from '../test-utils/index.js'
import { openTestDb } from '@learnn/storage-sqlite'

// r1-3: the send-order cutoff applies BEFORE the context limit.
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
const send = (deps: MentionPipelineDeps, ts: string, text: string) =>
  handleMention(
    deps,
    makeMentionEvent({ ts, threadTs: THREAD, text: `<@U_BOT> ${text}`, eventId: `E${text}` }),
  )

const lastAnswerPrompt = (a: FakeAnthropicClient): string =>
  a.prompts.filter(p => !isClassifyPrompt(p)).at(-1) as string

const listed = (prompt: string): string[] =>
  prompt
    .split('Current message')[0]!
    .split('\n')
    .filter(l => l.startsWith('- '))
    .map(l => l.replace(/^- (<@[^>]+>: )?/, '').trim())

async function registerRange(deps: MentionPipelineDeps, from: number, to: number) {
  for (let n = from; n <= to; n++) await send(deps, `20.0000${n}`, `m${n}`)
}

describe('answer context window excludes later-sent inputs before limiting (r1-3)', () => {
  it('r2-g1-w1: later-ts inputs registered earlier do not consume window slots', async () => {
    const { deps, anthropic } = setup()
    expect(CONTEXT_LIMIT).toBe(10)
    await registerRange(deps, 10, 21)
    await send(deps, '20.000090', 'late1')
    await send(deps, '20.000091', 'late2')
    await send(deps, '20.000050', 'current')
    const prompt = lastAnswerPrompt(anthropic)
    expect(listed(prompt)).toEqual(Array.from({ length: 10 }, (_, i) => `m${12 + i}`))
    expect(prompt).not.toContain('late1')
    expect(prompt).not.toContain('late2')
  })

  it('r2-g1-w2: with >= CONTEXT_LIMIT+1 later-ts inputs registered first, context is still the earlier ones', async () => {
    const { deps, anthropic } = setup()
    await send(deps, '20.000001', 'early1')
    await send(deps, '20.000002', 'early2')
    for (let n = 10; n <= 21; n++) await send(deps, `20.0001${n}`, `late${n}`)
    await send(deps, '20.000050', 'current')
    const prompt = lastAnswerPrompt(anthropic)
    expect(listed(prompt)).toEqual(['early1', 'early2'])
  })

  it('r2-g1-c1: in-order arrival over the limit keeps the last CONTEXT_LIMIT earlier inputs', async () => {
    const { deps, anthropic } = setup()
    await registerRange(deps, 10, 21)
    await send(deps, '20.000090', 'current')
    expect(listed(lastAnswerPrompt(anthropic))).toEqual(
      Array.from({ length: 10 }, (_, i) => `m${12 + i}`),
    )
  })
})
