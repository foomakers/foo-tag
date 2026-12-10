import { describe, it, expect } from 'vitest'
import { guardedModelCall, type BudgetContract, type ProxyRequest } from './index.js'

const req: ProxyRequest = {
  runId: 'r',
  jobId: 'j',
  model: 'm',
  promptTokens: 5,
  maxOutputTokens: 7,
}

function fakeBudget(allowed: boolean, calls: string[]): BudgetContract {
  return {
    check: r => {
      calls.push(`check:${r.promptTokens}+${r.maxOutputTokens}`)
      return { allowed } as { allowed: true }
    },
    record: u =>
      calls.push(`record:${u.inputTokens}/${u.outputTokens}/${u.runId}/${u.jobId}/${u.model}`),
  }
}

describe('model proxy budget enforcement', () => {
  it('checks before forwarding and records actual usage after the response', async () => {
    const calls: string[] = []
    const result = await guardedModelCall(fakeBudget(true, calls), req, async () => {
      calls.push('forward')
      return { response: 'hi', usage: { inputTokens: 4, outputTokens: 2 } }
    })
    expect(result).toEqual({ status: 'ok', response: 'hi' })
    expect(calls).toEqual(['check:5+7', 'forward', 'record:4/2/r/j/m'])
  })

  it('a blocked check short-circuits: nothing forwarded, nothing recorded', async () => {
    const calls: string[] = []
    const result = await guardedModelCall(fakeBudget(false, calls), req, async () => {
      calls.push('forward')
      return { response: 'x', usage: { inputTokens: 0, outputTokens: 0 } }
    })
    expect(result).toEqual({ status: 'refused', reason: 'budget' })
    expect(calls).toEqual(['check:5+7'])
  })

  it('does not record when the forward fails', async () => {
    const calls: string[] = []
    await expect(
      guardedModelCall(fakeBudget(true, calls), req, async () => {
        throw new Error('upstream')
      }),
    ).rejects.toThrow('upstream')
    expect(calls).toEqual(['check:5+7'])
  })
})
