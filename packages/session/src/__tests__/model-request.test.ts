import { describe, it, expect, onTestFinished, vi } from 'vitest'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'
import { createBudget, setLimit, setTariff, type Budget } from '../budget/index.js'
import { BudgetRefusal, budgetedRequest, outputCap } from '../model-request.js'

const model = 'test-model'
const provider = 'openai'
const run = { runId: 'run-1', jobId: 'job-1' }
const usage = { inputTokens: 7, outputTokens: 3 }

function fakeBudget(allowed = true) {
  const block = { id: 1, type: 'budget', binding: 'run', reason: 'over' } as const
  return {
    requiresInputBound: vi.fn(async () => false),
    check: vi.fn(async () =>
      allowed ? { allowed: true as const, worstCase: 1 } : { allowed, block },
    ),
    record: vi.fn(async () => 1),
  } satisfies Budget
}

function setup(budget: Budget = fakeBudget(), signal?: AbortSignal) {
  const send = vi.fn(async () => ({ value: 'ok', usage }))
  const promptTokens = vi.fn(async () => 10 as number | null)
  const call = (over: Partial<Parameters<typeof budgetedRequest<string>>[1]> = {}) =>
    budgetedRequest<string>(
      { budget, run, provider, model },
      { maxOutputTokens: 100, signal, promptTokens, send, ...over },
    )
  return { budget, send, promptTokens, call }
}

describe('outputCap', () => {
  it.each([
    [1024, undefined, 1024],
    [1024, 'low', 2048],
    [1024, 'medium', 4096],
    [1024, 'high', 8192],
    [256, 'high', 7424],
    [256, undefined, 256],
  ] as const)('base %i effort %s => %i', (base, effort, expected) => {
    expect(outputCap(base, effort)).toBe(expected)
  })
})

describe('budgetedRequest', () => {
  it('checks the bound, sends, records usage once', async () => {
    const { budget, send, call } = setup(fakeBudget())
    await expect(call()).resolves.toBe('ok')
    expect(budget.check).toHaveBeenCalledWith({
      ...run,
      provider,
      model,
      promptTokens: 10,
      maxOutputTokens: 100,
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(budget.record).toHaveBeenCalledExactlyOnceWith({ ...run, provider, model, ...usage })
  })

  it('records the checked worst case when usage is missing', async () => {
    const { budget, call } = setup(fakeBudget())
    await call({ send: async () => ({ value: 'ok', usage: undefined }) })
    expect(budget.record).toHaveBeenCalledExactlyOnceWith({
      ...run,
      provider,
      model,
      inputTokens: 10,
      outputTokens: 100,
    })
  })

  it('refuses without sending or recording', async () => {
    const { budget, send, call } = setup(fakeBudget(false))
    const error = await call().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(BudgetRefusal)
    expect((error as BudgetRefusal).block.reason).toBe('over')
    expect(send).not.toHaveBeenCalled()
    expect(budget.record).not.toHaveBeenCalled()
  })

  it('records nothing when send fails', async () => {
    const { budget, call } = setup(fakeBudget())
    await expect(call({ send: () => Promise.reject(new Error('boom')) })).rejects.toThrow('boom')
    expect(budget.record).not.toHaveBeenCalled()
  })

  it('refuses an unknown prompt size under a real cap', async () => {
    const db = openTestDb()
    onTestFinished(() => db.close())
    const store = sessionStore(db)
    await setTariff(store, model, { inputMicroPerToken: 1, outputMicroPerToken: 2 })
    await setLimit(store, 'run', 1_000_000)
    const { send, call } = setup(createBudget({ store }))
    await expect(call({ promptTokens: async () => null })).rejects.toBeInstanceOf(BudgetRefusal)
    expect(send).not.toHaveBeenCalled()
  })

  it('does not overlap two requests of one job', async () => {
    const budget = fakeBudget()
    const events: string[] = []
    const gate = Promise.withResolvers<void>()
    const first = setup(budget)
    const second = setup(budget)
    const a = first.call({
      send: async () => {
        events.push('send-a')
        await gate.promise
        return { value: 'a', usage }
      },
    })
    const b = second.call({
      promptTokens: async () => {
        events.push('prompt-b')
        return 10
      },
    })
    await vi.waitFor(() => expect(events).toEqual(['send-a']))
    await new Promise(r => setTimeout(r, 10))
    expect(events).toEqual(['send-a'])
    gate.resolve()
    await Promise.all([a, b])
    expect(events).toEqual(['send-a', 'prompt-b'])
  })

  it('aborts before promptTokens: nothing runs', async () => {
    const { budget, send, promptTokens, call } = setup(
      fakeBudget(),
      AbortSignal.abort(new Error('stop')),
    )
    await expect(call()).rejects.toThrow('stop')
    expect(promptTokens).not.toHaveBeenCalled()
    expect(budget.check).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('aborts before check', async () => {
    const controller = new AbortController()
    const { budget, send, call } = setup(fakeBudget(), controller.signal)
    const promptTokens = async () => (controller.abort(new Error('stop')), 10)
    await expect(call({ promptTokens })).rejects.toThrow('stop')
    expect(budget.check).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('aborts before send: no send, no record', async () => {
    const controller = new AbortController()
    const budget = fakeBudget()
    budget.check.mockImplementation(async () => {
      controller.abort(new Error('stop'))
      return { allowed: true as const, worstCase: 1 }
    })
    const { send, call } = setup(budget, controller.signal)
    await expect(call()).rejects.toThrow('stop')
    expect(send).not.toHaveBeenCalled()
    expect(budget.record).not.toHaveBeenCalled()
  })
})
