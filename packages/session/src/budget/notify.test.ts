import { describe, it, expect } from 'vitest'
import { FakeConversationPublisher } from '@learnn/shared/test-utils'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'
import { createBudget, setLimit, setTariff } from './index.js'
import { budgetBlockNotifier } from './notify.js'

describe('budget block thread message (AC1)', () => {
  it('a refused request posts one budget block message in the thread', async () => {
    const db = openTestDb()
    const publisher = new FakeConversationPublisher()
    const budget = createBudget({
      store: sessionStore(db),
      onBlock: budgetBlockNotifier(publisher, { channelId: 'C1', threadTs: '1.1' }),
    })
    await setTariff(sessionStore(db), 'm', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
    await setLimit(sessionStore(db), 'day', 10)
    const req = {
      runId: 'r',
      jobId: 'j',
      model: 'm',
      provider: 'anthropic',
      promptTokens: 11,
      maxOutputTokens: 0,
    }
    await budget.check(req)
    await budget.check(req)
    await Promise.resolve()
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]).toMatchObject({ channelId: 'C1', threadTs: '1.1' })
    expect(publisher.replies[0]?.text).toContain('Budget block')
  })
})
