import { expect, it, vi } from 'vitest'
import { issueCapability } from './capability.js'
import { modelGate } from './gate.js'
const context = { job: 'j', run: 'r', generation: 2 }
function setup() {
  const cap = issueCapability(context, 100)
  const audit = vi.fn()
  const forward = vi.fn(async () => new Response('ok'))
  const gate = modelGate({ context, cap, model: 'claude', audit, forward, now: () => 99 })
  const request = {
    method: 'POST',
    path: '/v1/messages',
    token: cap.token,
    body: { model: 'claude' },
    bytes: 18,
    beta: undefined,
  }
  return { cap, audit, forward, gate, request }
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
  const { cap, audit, forward, request } = setup()
  const gate = modelGate({ context, cap, model: 'claude', audit, forward, now: () => 100 })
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
it('returns a generic failure when the upstream rejects', async () => {
  const { gate, request, forward } = setup()
  forward.mockRejectedValueOnce(Error('private upstream detail'))
  const res = await gate(request, new AbortController().signal)
  expect(res.status).toBe(502)
  expect(await res.text()).not.toContain('private')
})
