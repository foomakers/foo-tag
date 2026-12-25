import { expect, it, vi } from 'vitest'
import { issueCapability } from './capability.js'
import { modelGate, type BudgetContract } from './gate.js'

const context = { job: 'j', run: 'r', generation: 2 }
const call = { jobId: 'j', runId: 'r', model: 'claude', provider: 'anthropic' }
const estimate = { ...call, promptTokens: 5, maxOutputTokens: 7 }

function setup(now = 99) {
  const cap = issueCapability(context, 100)
  // Use the existing Vitest call-order tracking to compare budget, audit and
  // forwarding calls. Socket integration tests exercise the real SQLite budget.
  const audit = vi.fn()
  const forward = vi.fn(async () => new Response('ok'))
  const check = vi.fn<BudgetContract['check']>(() => ({ allowed: true }))
  const record = vi.fn<BudgetContract['record']>()
  const requiresInputBound = vi.fn<BudgetContract['requiresInputBound']>(() => true)
  const gate = modelGate({
    context,
    cap,
    model: 'claude',
    provider: 'anthropic',
    audit,
    forward,
    budget: { check, record, requiresInputBound },
    countTokens: async () => 5,
    inputBound: async () => 5,
    now: () => now,
  })
  const request = {
    method: 'POST',
    path: '/v1/messages',
    token: cap.token,
    body: { model: 'claude', max_tokens: 7 },
    bytes: 18,
    beta: undefined,
  }
  return { audit, forward, gate, request, check, record, requiresInputBound }
}
it.each([
  [{ token: 'other' }, 403, 'rejected-capability'],
  [{ method: 'GET' }, 400, 'invalid-request'],
  [{ path: '/v1/messages?private=input' }, 400, 'invalid-request'],
  [{ body: null }, 400, 'invalid-request'],
  [{ body: { model: 'claude', fallbacks: 'default' } }, 403, 'refused-provider'],
  [{ body: { model: 'claude', fallbacks: [{ model: 'other' }] } }, 403, 'refused-provider'],
  [
    { body: { model: 'claude', tools: [{ type: 'advisor_20260301', model: 'other' }] } },
    403,
    'refused-provider',
  ],
  [{ beta: 'server-side-fallback-2026-07-01' }, 403, 'refused-provider'],
  [{ body: {} }, 403, 'refused-provider'],
  [{ body: { model: 'other' } }, 403, 'refused-provider'],
  [{ body: { model: 'claude', provider: 'other' } }, 403, 'refused-provider'],
])('rejects %j and audits without forwarding', async (over, status, outcome) => {
  const { audit, forward, gate, request } = setup()
  expect((await gate({ ...request, ...over }, new AbortController().signal)).status).toBe(status)
  expect(forward).not.toHaveBeenCalled()
  expect(audit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ ...context, outcome, bytes: 18 }),
  )
  expect(JSON.stringify(audit.mock.calls)).not.toContain('private=input')
})
it('refuses an expired capability and records the denial', async () => {
  const { gate, audit, forward, request } = setup(100)
  expect((await gate(request, new AbortController().signal)).status).toBe(403)
  expect(audit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ outcome: 'rejected-capability' }),
  )
  expect(forward).not.toHaveBeenCalled()
})
it('records the forwarding decision before dispatch and fails closed if recording fails', async () => {
  const { gate, request, audit, forward } = setup()
  expect(
    await (
      await gate(
        { ...request, beta: 'fine-grained-tool-streaming-2025-05-14' },
        new AbortController().signal,
      )
    ).text(),
  ).toBe('ok')
  expect(audit).toHaveBeenCalledBefore(forward)
  audit.mockImplementationOnce(() => {
    throw Error('db down')
  })
  await expect(gate(request, new AbortController().signal)).rejects.toThrow()
  expect(forward).toHaveBeenCalledTimes(1)
})
it('checks the budget before forwarding and records actual usage after the response', async () => {
  const { gate, request, check, forward, record, requiresInputBound } = setup()
  const reply = { content: 'hi', usage: { input_tokens: 4, output_tokens: 2 } }
  forward.mockResolvedValueOnce(Response.json(reply))
  const res = await gate(request, new AbortController().signal)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual(reply)
  expect(requiresInputBound).toHaveBeenCalledExactlyOnceWith('claude', 'anthropic')
  expect(check).toHaveBeenCalledExactlyOnceWith(estimate)
  expect(check).toHaveBeenCalledBefore(forward)
  expect(forward).toHaveBeenCalledTimes(1)
  expect(forward).toHaveBeenCalledBefore(record)
  expect(record).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ ...call, inputTokens: 4, outputTokens: 2 }),
  )
})
it('refuses a blocked request without forwarding or recording usage', async () => {
  const { gate, request, check, forward, record, audit } = setup()
  check.mockReturnValueOnce({ allowed: false })
  expect((await gate(request, new AbortController().signal)).status).toBe(403)
  expect(check).toHaveBeenCalledExactlyOnceWith(estimate)
  expect(audit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ outcome: 'refused-budget' }),
  )
  expect(forward).not.toHaveBeenCalled()
  expect(record).not.toHaveBeenCalled()
})

it('holds one lease until JSON accounting and lets a separate lease proceed', async () => {
  const { gate, request, check, forward, record } = setup()
  const signal = new AbortController().signal
  forward.mockResolvedValueOnce(Response.json({ usage: { input_tokens: 2, output_tokens: 1 } }))
  const first = await gate(request, signal)
  const second = gate(request, signal)
  const other = setup()
  expect((await other.gate(other.request, signal)).status).toBe(200)
  await first.json()
  expect((await second).status).toBe(200)
  expect(record.mock.invocationCallOrder[0]).toBeLessThan(check.mock.invocationCallOrder[1]!)
})

it('skips a cancelled waiter and releases the lease on failure or cancellation', async () => {
  const { gate, request, forward } = setup()
  const signal = new AbortController().signal
  const stalled = new ReadableStream()
  forward.mockResolvedValueOnce(
    new Response(stalled, { headers: { 'content-type': 'text/event-stream' } }),
  )
  const first = await gate(request, signal)
  const waiting = new AbortController()
  const second = gate(request, waiting.signal)
  await new Promise(resolve => setImmediate(resolve))
  waiting.abort()
  await first.body!.cancel()
  await expect(second).rejects.toMatchObject({ name: 'AbortError' })
  forward.mockRejectedValueOnce(new Error('offline'))
  expect((await gate(request, signal)).status).toBe(502)
  expect((await gate(request, signal)).status).toBe(200)
  expect(forward).toHaveBeenCalledTimes(3)
})
it('returns a generic failure without recording usage when the upstream rejects', async () => {
  const { gate, request, check, forward, record } = setup()
  forward.mockRejectedValueOnce(Error('private upstream detail'))
  const res = await gate(request, new AbortController().signal)
  expect(res.status).toBe(502)
  expect(await res.text()).not.toContain('private')
  expect(check).toHaveBeenCalledExactlyOnceWith(estimate)
  expect(check).toHaveBeenCalledBefore(forward)
  expect(record).not.toHaveBeenCalled()
})
