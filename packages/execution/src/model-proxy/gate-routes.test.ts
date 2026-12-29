import { expect, it, vi } from 'vitest'
import { responsesTurn } from '../test-utils/index.js'
import { issueCapability } from './capability.js'
import { modelGate, type BudgetContract } from './gate.js'
import { responsesApi } from './responses-api.js'

const context = { job: 'j', run: 'r', generation: 1 }
const call = { jobId: 'j', runId: 'r', model: 'gpt-x', provider: 'openai' }
const signal = new AbortController().signal

function setup(enabled: () => boolean | 'unknown' = () => true) {
  const cap = issueCapability(context, 100)
  const audit = vi.fn(async (_row: { outcome: string; path: string }) => {})
  const forward = vi.fn(async () => responsesTurn('gpt-x', { text: 'hi' }))
  const check = vi.fn<BudgetContract['check']>(() => ({ allowed: true }))
  const record = vi.fn<BudgetContract['record']>()
  const upstream = { countTokens: async () => 1000, inputBound: async () => 1000, forward }
  const gate = modelGate({
    context,
    cap,
    model: 'gpt-x',
    provider: 'openai',
    api: responsesApi({ provider: 'openai', model: 'gpt-x' }),
    upstream: async () => {
      const current = enabled()
      if (current === 'unknown') throw new Error('settings unavailable')
      return current ? upstream : undefined
    },
    budget: { check, record, requiresInputBound: () => true },
    audit,
    now: () => 0,
  })
  const request = {
    method: 'POST',
    path: '/v1/responses',
    token: cap.token,
    body: { model: 'gpt-x', input: [], max_output_tokens: 50, stream: true },
    bytes: 200,
    beta: undefined,
  }
  return { gate, request, audit, forward, check, record }
}

it('checks the full input ceiling first, then charges the reported usage once', async () => {
  const { gate, request, audit, forward, check, record } = setup()
  const response = await gate(request, signal)
  expect(await response.text()).toContain('response.completed')
  expect(check).toHaveBeenCalledExactlyOnceWith({
    ...call,
    promptTokens: 1000,
    maxOutputTokens: 50,
  })
  expect(check).toHaveBeenCalledBefore(forward)
  // Cached input is part of the provider's input count.
  expect(record).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ ...call, inputTokens: 10, outputTokens: 5 }),
  )
  expect(audit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ outcome: 'forward', path: '/v1/responses' }),
  )
})

it.each<[string, boolean | 'unknown', object]>([
  ['a provider switched off', false, {}],
  ['a route whose settings cannot be read', 'unknown', {}],
  ['the endpoint of another provider', true, { path: '/v1/messages' }],
  ['another model', true, { body: { model: 'gpt-y', max_output_tokens: 5 } }],
])('refuses and audits %s, with no generation', async (_name, enabled, over) => {
  const { gate, request, audit, forward, record } = setup(() => enabled)
  expect((await gate({ ...request, ...over }, signal)).status).toBeGreaterThanOrEqual(400)
  expect(audit).toHaveBeenCalledOnce()
  expect(audit.mock.calls[0]?.[0].outcome).not.toBe('forward')
  expect(forward).not.toHaveBeenCalled()
  expect(record).not.toHaveBeenCalled()
})

it('rechecks provider access after a queued generation acquires the lease', async () => {
  let enabled = true
  const { gate, request, audit, forward, check } = setup(() => enabled)
  const first = await gate(request, signal)
  const queued = gate(request, signal)
  await new Promise(resolve => setImmediate(resolve))
  enabled = false
  await first.text()

  expect((await queued).status).toBe(403)
  expect(check).toHaveBeenCalledOnce()
  expect(forward).toHaveBeenCalledOnce()
  expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'refused-provider' }))
})

it('rechecks provider access after waiting for an outstanding settlement', async () => {
  let enabled = true
  const { gate, request, audit, forward, check, record } = setup(() => enabled)
  const started = Promise.withResolvers<void>()
  const settled = Promise.withResolvers<void>()
  record.mockRejectedValueOnce(new Error('ledger unavailable')).mockImplementationOnce(() => {
    started.resolve()
    return settled.promise
  })
  await expect((await gate(request, signal)).text()).rejects.toThrow('ledger unavailable')

  const queued = gate(request, signal)
  await started.promise
  enabled = false
  settled.resolve()

  expect((await queued).status).toBe(403)
  expect(check).toHaveBeenCalledOnce()
  expect(forward).toHaveBeenCalledOnce()
  expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'refused-provider' }))
})

it.each(['reported', 'fallback'])(
  'requires %s usage to settle before the next check',
  async kind => {
    const { gate, request, audit, forward, check, record } = setup()
    record.mockImplementation(async () => {
      throw new Error('ledger unavailable')
    })
    if (kind === 'fallback') {
      const broken = new ReadableStream({
        start(controller) {
          controller.error(new Error('reset'))
        },
      })
      forward.mockResolvedValueOnce(
        new Response(broken, { headers: { 'content-type': 'text/event-stream' } }),
      )
    }
    const first = await gate(request, signal)
    const queued = gate(request, signal)
    await expect(first.text()).rejects.toThrow()

    expect((await queued).status).toBe(503)
    expect(check).toHaveBeenCalledOnce()
    expect(forward).toHaveBeenCalledOnce()
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'refused-budget' }))
    const counts =
      kind === 'reported'
        ? { inputTokens: 10, outputTokens: 5 }
        : { inputTokens: 200, outputTokens: 50 }
    expect(record.mock.calls[0]?.[0]).toMatchObject({ ...counts, settlementId: expect.any(String) })
    expect(record.mock.calls[1]).toEqual(record.mock.calls[0])

    record.mockImplementation(async () => {})
    check.mockReturnValueOnce({ allowed: false })
    expect((await gate(request, signal)).status).toBe(403)
    expect(record.mock.calls[2]).toEqual(record.mock.calls[0])
    expect(record.mock.invocationCallOrder[2]).toBeLessThan(check.mock.invocationCallOrder[1]!)
    expect(forward).toHaveBeenCalledOnce()
  },
)

it('charges the checked maximum when the stream breaks before any usage', async () => {
  const { gate, request, forward, record } = setup()
  const broken = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from('data: {"type":"response.created"}\n\n'))
      controller.error(new Error('reset'))
    },
  })
  forward.mockResolvedValueOnce(
    new Response(broken, { headers: { 'content-type': 'text/event-stream' } }),
  )
  await expect((await gate(request, signal)).text()).rejects.toThrow()
  // No text of 200 bytes holds more than 200 tokens.
  await vi.waitFor(() =>
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...call, inputTokens: 200, outputTokens: 50 }),
    ),
  )
  expect((await gate(request, signal)).status).toBe(200)
})

it('does not charge a request the provider refused, and lets the next one go', async () => {
  const { gate, request, forward, record } = setup()
  forward.mockResolvedValueOnce(new Response(null, { status: 429 }))
  expect((await gate(request, signal)).status).toBe(429)
  expect(record).not.toHaveBeenCalled()
  forward.mockRejectedValueOnce(new Error('timeout'))
  expect((await gate(request, signal)).status).toBe(502)
  expect((await gate(request, signal)).status).toBe(200)
})
