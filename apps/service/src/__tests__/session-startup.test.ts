import { expect, it, vi } from 'vitest'
import {
  begin,
  create,
  interrupt,
  message,
  open,
  prompt,
  send,
  session,
  stream,
} from './sessions-http.js'

it.each([
  { fault: 'disconnect', refuseInterrupt: false },
  { fault: 'disconnect', refuseInterrupt: true },
  { fault: 'gateway timeout', refuseInterrupt: false },
])('interrupts after prompt acceptance and $fault (refused $refuseInterrupt)', async options => {
  const run = begin({ refuseInterrupt: options.refuseInterrupt })
  const transport = globalThis.fetch
  let subscription: AbortSignal | undefined
  let active = false
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const route = request.method + ' ' + request.url
    if (route === stream) subscription = request.signal
    const response = await transport(input, init)
    if (route !== send || !response.ok) return response
    const { events } = await request.json()
    if (events[0].type === 'user.interrupt') {
      active = false
      return response
    }
    // The remote turn starts before the client loses the acknowledgement.
    active = true
    run.frame({ type: 'session.status_running' })
    if (options.fault === 'disconnect') throw new TypeError('connection reset')
    return new Response(null, { status: 504 })
  })

  const outcome = await run.opening
  expect(outcome.ok).toBe(false)
  expect(subscription?.aborted).toBe(true)
  expect
    .soft(run.calls.filter(c => c.route === send).map(c => c.body))
    .toEqual([{ events: [message(prompt)] }, { events: [interrupt] }])
  expect.soft(active).toBe(options.refuseInterrupt)
  expect(run.edits).toHaveLength(1)
  for (const field of run.edits[0]!.fields) {
    expect.soft(field).not.toMatch(/nothing is running|try again|retry|stopped|connection reset/i)
  }
  run.unpublished(/may still be running/i)
})

it('treats a refused prompt as a definite startup failure', async () => {
  const run = await open({ reject: 'send' })
  expect(run.outcome.ok).toBe(false)
  expect(run.calls.filter(c => c.route === send).map(c => c.body)).toEqual([
    { events: [message(prompt)] },
  ])
  run.unpublished(/couldn't start/i)
})

it.each([
  { route: create, fault: 'invalid JSON' },
  { route: create, fault: 'transport' },
  { route: stream, fault: 'transport' },
  { route: stream, fault: 'forbidden' },
  { route: send, fault: 'forbidden' },
])('keeps $fault details out of both Slack fields for $route', async ({ route, fault }) => {
  const run = begin()
  const transport = globalThis.fetch
  let reached = false
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    if (request.method + ' ' + request.url !== route) return transport(input, init)
    reached = true
    if (fault === 'transport') throw new Error('privateXYZ ' + route)
    if (fault === 'invalid JSON') return new Response('privateXYZ')
    return Response.json({ message: 'privateXYZ' }, { status: 403 })
  })

  const outcome = await run.opening
  expect(reached).toBe(true)
  if (outcome.ok) throw new Error('Expected startup failure')
  run.unpublished(/couldn't start/i)
  expect(run.edits).toHaveLength(1)
  expect(run.edits[0]!.fields).toEqual([outcome.notice, outcome.notice])
  expect(outcome.notice).not.toContain(session)
  expect(outcome.notice).not.toMatch(/privateXYZ|JSON|unexpected token|403|anthropic|\/v1\//i)
})
