import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { createBudget, setLimit, setTariff } from '@learnn/session'
import { guardedModelCall } from './index.js'

describe('proxy over the real session budget contract', () => {
  it('forwards while within limits, then refuses without forwarding', async () => {
    const db = openTestDb()
    const budget = createBudget({ db })
    setTariff(db, 'm', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
    setLimit(db, 'run', 25)
    let forwarded = 0
    const call = () =>
      guardedModelCall(
        budget,
        { runId: 'r', jobId: 'j', model: 'm', promptTokens: 5, maxOutputTokens: 5 },
        async () => {
          forwarded++
          return { response: 'ok', usage: { inputTokens: 5, outputTokens: 5 } }
        },
      )
    expect((await call()).status).toBe('ok')
    expect((await call()).status).toBe('ok')
    expect((await call()).status).toBe('refused') // 20 spent + 10 worst > 25
    expect(forwarded).toBe(2)
  })
})
