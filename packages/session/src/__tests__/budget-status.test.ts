import { describe, it, expect } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { FakeAnthropicClient } from '../test-utils/index.js'
import { handleMention } from '../pipeline.js'
import { budgetStatus, createBudget, setLimit, setTariff } from '../budget/index.js'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'

describe('status shows budget (AC4)', () => {
  it('posts budget used and the active budget block through the status command', async () => {
    const db = openTestDb()
    const now = new Date('2026-03-10T10:00:00Z')
    const budget = createBudget({ store: sessionStore(db), now: () => now })
    await setTariff(sessionStore(db), 'm', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
    await setLimit(sessionStore(db), 'run', 2_000_000)
    await budget.record({
      runId: 'r',
      jobId: 'j',
      model: 'm',
      inputTokens: 1_500_000,
      outputTokens: 0,
    })
    await budget.check({
      runId: 'r',
      jobId: 'j',
      model: 'm',
      promptTokens: 600_000,
      maxOutputTokens: 0,
    })
    const publisher = new FakeSlackPublisher()
    await handleMention(
      {
        config: makeTestConfig(),
        allowlist: { isAllowed: () => true },
        inputs: new SqliteInputStore(db),
        anthropic: new FakeAnthropicClient({ reply: 'unused' }),
        publisher,
        backlog: new FakeGitHubBacklogApi({ issues: [] }),
        logger: createLogger('silent'),
        budget: () => budgetStatus(sessionStore(db), { runId: 'r', jobId: 'j', now }),
      },
      makeMentionEvent({ ts: '1.1', text: '<@U_BOT> status' }),
    )
    const text = publisher.replies[0]?.text ?? ''
    expect(text).toContain('run $1.50 / $2.00')
    expect(text).toContain('run:r')
  })
})
