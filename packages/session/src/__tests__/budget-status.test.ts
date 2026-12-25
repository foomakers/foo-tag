import { describe, it, expect } from 'vitest'
import {
  makeTestConfig,
  FakeConversationPublisher,
  makeChannelMessage,
  withChannels,
} from '@learnn/shared/test-utils'
import { openTestDb, sessionStore, SqliteInputStore } from '@learnn/storage-sqlite'
import { createLogger } from '@learnn/shared'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { FakeAnthropicClient } from '../test-utils/index.js'
import { handleMention } from '../pipeline.js'
import { budgetStatus, createBudget, setLimit, setTariff } from '../budget/index.js'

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
      provider: 'anthropic',
      inputTokens: 1_500_000,
      outputTokens: 0,
    })
    await budget.check({
      runId: 'r',
      jobId: 'j',
      model: 'm',
      provider: 'anthropic',
      promptTokens: 600_000,
      maxOutputTokens: 0,
    })
    const publisher = new FakeConversationPublisher()
    await handleMention(
      {
        ...withChannels(makeTestConfig()),
        allowlist: { isAllowed: () => true },
        inputs: new SqliteInputStore(db),
        anthropic: new FakeAnthropicClient({ reply: 'unused' }),
        publisher,
        backlog: new FakeGitHubBacklogApi({ issues: [] }),
        logger: createLogger('silent'),
        budget: () => budgetStatus(sessionStore(db), { runId: 'r', jobId: 'j', now }),
      },
      makeChannelMessage({ ts: '1.1', text: 'status' }),
    )
    const text = publisher.replies[0]?.text ?? ''
    expect(text).toContain('run $1.50 / $2.00')
    expect(text).toContain('run:r')
  })
})
