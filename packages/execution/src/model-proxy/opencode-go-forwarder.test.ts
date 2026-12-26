import { expect, it } from 'vitest'
import { anthropicTurn } from '../test-utils/index.js'
import { trackUsage } from './anthropic-forwarder.js'
import { checkOpenCodeGoKey, openCodeGoForwarder } from './opencode-go-forwarder.js'

// Synthetic transports only. Live verification is deferred.
const key = 'synthetic-workspace-key'
const base = 'https://opencode.ai/inference/go/v1'
const body = { model: 'minimax-m3', max_tokens: 64, messages: [], stream: true }
const signal = new AbortController().signal

function fixture(reply: () => Response) {
  const requests: Request[] = []
  const transport: typeof fetch = async (url, init) => {
    requests.push(new Request(url, init))
    return reply()
  }
  return { requests, transport }
}

it.each([
  [200, 'accepted'],
  [401, 'refused'],
  [403, 'refused'],
  [429, 'unreachable'],
  [503, 'unreachable'],
] as const)(
  'checks usage once with a synthetic bearer credential (%i)',
  async (status, verdict) => {
    const { requests, transport } = fixture(() => Response.json({ usage: {} }, { status }))
    expect(await checkOpenCodeGoKey(key, transport)).toBe(verdict)
    expect(requests).toHaveLength(1)
    const [request] = requests
    expect(request).toMatchObject({ url: base + '/usage', method: 'GET', redirect: 'error' })
    expect(request!.headers.get('authorization')).toBe(`Bearer ${key}`)
    expect(request!.headers.get('user-agent')).toMatch(/FooTag/i)
  },
)

it('refuses blank and Claude subscription credentials before transport', async () => {
  const { requests, transport } = fixture(() => Response.json({}))
  for (const value of ['  ', ' sk-ant-oat01-test-only ']) {
    expect(await checkOpenCodeGoKey(value, transport)).toBe('refused')
    expect(() => openCodeGoForwarder(value, 's', transport)).toThrow('model route unavailable')
  }
  expect(requests).toEqual([])
})

it('never exposes a transport failure or treats a login page as a valid check', async () => {
  const { transport } = fixture(() => {
    throw new Error(key)
  })
  expect(await checkOpenCodeGoKey(key, transport)).toBe('unreachable')
  expect(await checkOpenCodeGoKey(key, async () => new Response('<html/>'))).toBe('unreachable')
  const upstream = openCodeGoForwarder(key, 's', transport)
  const response = await upstream.forward(body, undefined, signal)
  expect(response.status).toBe(502)
  expect(await response.text()).toBe('')
})

it('injects host headers, shares one session, meters Messages and makes no count call', async () => {
  const { requests, transport } = fixture(() => anthropicTurn(body.model, { text: 'done' }))
  const upstream = openCodeGoForwarder(key, 'session-1', transport)
  expect(await upstream.countTokens(body, undefined, signal)).toBe(0)
  expect(await upstream.inputBound(body.model, 0, signal)).toBeNull()
  const usage: unknown[] = []
  const beta = 'fine-grained-tool-streaming-2025-05-14'
  for (let i = 0; i < 2; i++) {
    const result = await upstream.forward(body, beta, signal)
    expect(await trackUsage(result, counts => usage.push(counts)).text()).toContain('done')
  }
  expect(requests).toHaveLength(2)
  for (const request of requests) {
    expect(request).toMatchObject({ url: base + '/messages', method: 'POST', redirect: 'error' })
    expect(request.headers.get('user-agent')).toMatch(/FooTag/i)
    expect(request.headers.get('x-opencode-session')).toBe('session-1')
    expect(request.headers.get('x-api-key')).toBe(key)
    expect(request.headers.get('anthropic-version')).toBe('2023-06-01')
    expect(request.headers.get('anthropic-beta')).toBe(beta)
    expect(await request.json()).toEqual(body)
  }
  expect(usage).toEqual(Array(2).fill({ inputTokens: 10, outputTokens: 5 }))
})

it.each([401, 403, 429, 502])(
  'strips upstream failure details without fallback (%i)',
  async status => {
    const { requests, transport } = fixture(
      () => new Response(key, { status, statusText: key, headers: { detail: key } }),
    )
    const upstream = openCodeGoForwarder(key, 's', transport)
    const result = await upstream.forward(body, undefined, signal)
    expect(requests).toHaveLength(1)
    expect(result.status).toBe(status)
    expect(result.statusText).toBe('')
    expect(result.headers.has('detail')).toBe(false)
    expect(await result.text()).toBe('')
  },
)

it('withholds a credential echoed even in a split event on a successful stream', async () => {
  const { transport } = fixture(() => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: ' + key.slice(0, 8)))
        controller.enqueue(new TextEncoder().encode(key.slice(8) + '\n\n'))
        controller.close()
      },
    })
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', detail: key } })
  })
  const upstream = openCodeGoForwarder(key, 's', transport)
  const result = await upstream.forward(body, undefined, signal)
  expect(result.headers.has('detail')).toBe(false)
  expect(await result.text()).not.toContain(key)
})

it.each([
  ['text_delta', 'text'],
  ['thinking_delta', 'thinking'],
  ['input_json_delta', 'partial_json'],
] as const)(
  'redacts a decoded echo spanning %s events without losing usage',
  async (type, field) => {
    const event = (name: string, data: object) =>
      `event: ${name}\r\ndata: ${JSON.stringify({ type: name, ...data })}\r\n\r\n`
    const delta = (part: string) =>
      event('content_block_delta', { index: 0, delta: { type, [field]: part } })
    const wire = [
      event('message_start', { message: { usage: { input_tokens: 10 } } }),
      delta((field === 'partial_json' ? '{"value":"' : '') + 'before ' + key.slice(0, 8)),
      event('ping', {}),
      delta(key.slice(8, 15)).replace('work', '\\u0077ork'),
      delta(key.slice(15) + ' after syn' + (field === 'partial_json' ? '"}' : '')),
      event('content_block_stop', { index: 0 }),
      event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }),
      event('message_stop', {}),
    ].join('')
    const { transport } = fixture(() => {
      const stream = new ReadableStream({
        start(controller) {
          for (const chunk of wire.match(/.{1,13}/gs)!) controller.enqueue(Buffer.from(chunk))
          controller.close()
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    })
    const result = await openCodeGoForwarder(key, 's', transport).forward(body, undefined, signal)
    const usage: unknown[] = []
    const reply = await trackUsage(result, counts => usage.push(counts)).text()
    const events = reply
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => JSON.parse(line.slice(5)))
    const output = events.map(e => e.delta?.[field]).join('')
    expect(field === 'partial_json' ? JSON.parse(output).value : output).toBe(
      'before [redacted] after syn',
    )
    expect(events).toContainEqual({ type: 'ping' })
    expect(usage).toEqual([{ inputTokens: 10, outputTokens: 5 }])
  },
)

it('redacts escaped credential strings and property names in a JSON response', async () => {
  const escaped = key.replace('work', '\\u0077ork')
  const { transport } = fixture(
    () =>
      new Response(
        '{"content":[{"type":"text","text":"before ' +
          escaped +
          ' after"}],"metadata":{"' +
          escaped +
          '":"' +
          escaped +
          '"}}',
        { headers: { 'content-type': 'application/json' } },
      ),
  )
  const result = await openCodeGoForwarder(key, 's', transport).forward(body, undefined, signal)
  expect(await result.json()).toEqual({
    content: [{ type: 'text', text: 'before [redacted] after' }],
    metadata: { '[redacted]': '[redacted]' },
  })
})

it('redacts a nested JSON escape across tool input deltas before reconstruction', async () => {
  const event = (name: string, data: object) =>
    `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`
  const delta = (partial_json: string) =>
    event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json } })
  const nested = JSON.stringify({ value: 'before ' + key + ' after' }).replace('work', '\\u0077ork')
  const wire = [
    event('content_block_start', {
      index: 0,
      content_block: { type: 'tool_use', id: 't', name: 'fixture', input: {} },
    }),
    delta(nested.slice(0, nested.indexOf('\\u') + 3)),
    event('ping', {}),
    delta(nested.slice(nested.indexOf('\\u') + 3)),
    event('content_block_stop', { index: 0 }),
    event('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }),
    event('message_stop', {}),
  ].join('')
  const { transport } = fixture(
    () => new Response(wire, { headers: { 'content-type': 'text/event-stream' } }),
  )
  const result = await openCodeGoForwarder(key, 's', transport).forward(body, undefined, signal)
  const reply = await result.text()
  const events = reply
    .split('\n')
    .filter(line => line.startsWith('data:'))
    .map(line => JSON.parse(line.slice(5)))
  const reconstructed = events.map(e => e.delta?.partial_json).join('')
  expect(JSON.parse(reconstructed)).toEqual({ value: 'before [redacted] after' })
  expect(events).toContainEqual({ type: 'ping' })
})

it('fails closed for malformed JSON rather than forwarding an escaped credential', async () => {
  const escaped = key.replace('work', '\\u0077ork')
  const { transport } = fixture(
    () => new Response('{"text":"' + escaped, { headers: { 'content-type': 'application/json' } }),
  )
  const result = await openCodeGoForwarder(key, 's', transport).forward(body, undefined, signal)
  expect(result.status).toBe(502)
  expect(await result.text()).toBe('')
})

it('never emits an incomplete tool argument even when the stream ends early', async () => {
  const event = (name: string, data: object) =>
    `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`
  const escaped = key.replace('work', '\\u0077ork')
  const wire = event('content_block_delta', {
    index: 0,
    delta: { type: 'input_json_delta', partial_json: '{"text":"' + escaped },
  })
  const { transport } = fixture(
    () => new Response(wire, { headers: { 'content-type': 'text/event-stream' } }),
  )
  const result = await openCodeGoForwarder(key, 's', transport).forward(body, undefined, signal)
  await expect(result.text()).rejects.toThrow('invalid model response')
})

it('fails closed for oversized non-streaming responses', async () => {
  const oversized = 'x'.repeat(4 * 1024 * 1024)
  const { transport } = fixture(() => Response.json({ text: oversized + key }))
  const result = await openCodeGoForwarder(key, 's', transport).forward(body, undefined, signal)
  expect(result.status).toBe(502)
  expect(await result.text()).toBe('')
})

it('bounds incomplete tool arguments before their held deltas reach the caller', async () => {
  const event = (name: string, data: object) =>
    `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`
  const delta = (partial_json: string) =>
    event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json } })
  const chunk = 'x'.repeat(1024 * 1024)
  const wire = [
    delta('{"text":"' + chunk),
    delta(chunk),
    delta(chunk),
    delta(chunk + key + '"}'),
    event('content_block_stop', { index: 0 }),
  ].join('')
  const { transport } = fixture(
    () => new Response(wire, { headers: { 'content-type': 'text/event-stream' } }),
  )
  const result = await openCodeGoForwarder(key, 's', transport).forward(body, undefined, signal)
  await expect(result.text()).rejects.toThrow('invalid model response')
})
