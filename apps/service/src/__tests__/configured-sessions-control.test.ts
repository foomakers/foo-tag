import { createRequire } from 'node:module'
import { expect, it } from 'vitest'
import {
  create,
  stream,
  send,
  open,
  transport,
  mount,
  message,
  prompt,
  interrupt,
} from './sessions-http.js'

it('C4 stops before session creation when GitHub cannot resolve HEAD', async () => {
  const run = await open({ reject: 'head' })
  expect(run.outcome.ok).toBe(false)
  expect(run.routes()).toEqual([
    'GET https://api.github.com/repos/learnn-com/learnn-tag/commits/HEAD',
  ])
  run.unpublished(/couldn't start.*revision unavailable/i)
})

it('C5 the installed beta.sessions client speaks the fixture protocol', async () => {
  const require = createRequire(import.meta.url)
  const { default: Anthropic } = createRequire(require.resolve('@learnn/session'))(
    '@anthropic-ai/sdk',
  )
  const http = transport({})
  const client = new Anthropic({
    apiKey: 'sk-test',
    fetch: globalThis.fetch,
    baseURL: 'https://api.anthropic.com',
    maxRetries: 0,
  })
  const sessions = client.beta.sessions
  const { id } = await sessions.create(mount)
  const events = await sessions.events.stream(id)
  await sessions.events.send(id, { events: [message(prompt)] })
  http.frame({ type: 'agent.message', content: [{ type: 'text', text: 'café' }] })
  await sessions.events.send(id, { events: [interrupt] })
  http.frame(interrupt)
  http.frame({ type: 'session.status_idle', stop_reason: { type: 'end_turn' }, stop_details: null })
  http.drop()
  const seen = []
  for await (const event of events) seen.push(event)
  expect(seen).toMatchObject([
    { type: 'agent.message', content: [{ type: 'text', text: 'café' }] },
    interrupt,
    { type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
  ])
  expect(http.calls.map(c => [c.route, c.body])).toEqual([
    [create, mount],
    [stream, undefined],
    [send, { events: [message(prompt)] }],
    [send, { events: [interrupt] }],
  ])
  for (const call of http.calls)
    expect(call.headers.get('anthropic-beta')).toBe('managed-agents-2026-04-01')
})
