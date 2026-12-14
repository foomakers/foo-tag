import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { FakeSlackPublisher } from '@learnn/slack/test-utils'
import { createBudget, setLimit, setTariff } from './index.js'
import { budgetBlockNotifier } from './notify.js'

describe('budget block thread message (AC1)', () => {
  it('a refused request posts one budget block message in the thread', async () => {
    const db = openTestDb()
    const publisher = new FakeSlackPublisher()
    const budget = createBudget({
      db,
      onBlock: budgetBlockNotifier(publisher, { channelId: 'C1', threadTs: '1.1' }),
    })
    setTariff(db, 'm', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
    setLimit(db, 'day', 10)
    const req = { runId: 'r', jobId: 'j', model: 'm', promptTokens: 11, maxOutputTokens: 0 }
    budget.check(req)
    budget.check(req)
    await Promise.resolve()
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]).toMatchObject({ channelId: 'C1', threadTs: '1.1' })
    expect(publisher.replies[0]?.text).toContain('Budget block')
  })
})
