import { assert, expect, it } from 'vitest'
import { anthropicForwarder, trackUsage } from './anthropic-forwarder.js'

it('injects the service key at the SDK transport and returns the open SSE stream', async () => {
  const stream = new TransformStream()
  const requests: Request[] = []
  const forward = anthropicForwarder('service-only', async (input, init) => {
    requests.push(new Request(input, init))
    return new Response(stream.readable, { headers: { 'content-type': 'text/event-stream' } })
  })
  const body = { model: 'claude', stream: true, messages: [] }
  const response = await forward(body, 'tools-test', new AbortController().signal)
  const [request] = requests
  assert.isDefined(request)
  expect(request.url).toBe('https://api.anthropic.com/v1/messages?beta=true')
  expect(request.headers.get('authorization')).toBe('Bearer service-only')
  expect(request.headers.get('anthropic-beta')).toBe('tools-test')
  expect(await request.json()).toEqual(body)
  expect(request.redirect).toBe('error')
  expect(response.body).toBe(stream.readable)
  await response.body?.cancel()
})

it.each(['cancel', 'error'])(
  'charges the final delta before lease release on %s without message_stop',
  async end => {
    const stream = new TransformStream<Uint8Array, Uint8Array>()
    const writer = stream.writable.getWriter()
    const response = new Response(stream.readable, {
      headers: { 'content-type': 'text/event-stream' },
    })
    const events: unknown[] = []
    const released = Promise.withResolvers<void>()
    const reader = trackUsage(
      response,
      usage => events.push(usage),
      () => {
        events.push('released')
        released.resolve()
      },
    ).body!.getReader()
    const chunk = Buffer.from(
      'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n' +
        'data: {"type":"message_delta","delta":{"stop_reason":null},"usage":{"output_tokens":2}}\n\n' +
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
    )
    const read = reader.read()
    await writer.write(chunk)
    expect((await read).value).toEqual(chunk)
    if (end === 'cancel') await reader.cancel()
    else {
      await writer.abort(new Error('interrupted'))
      await expect(reader.read()).rejects.toThrow('interrupted')
    }
    await released.promise
    expect(events).toEqual([{ inputTokens: 10, outputTokens: 5 }, 'released'])
  },
)

it.each(['cancel', 'error', 'eof'])(
  'records usage once before relaying message_stop even on %s',
  async end => {
    let upstream!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        upstream = controller
      },
    })
    const response = new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    const charges: { inputTokens: number; outputTokens: number }[] = []
    const reader = trackUsage(response, value => charges.push(value)).body!.getReader()
    const usage = { input_tokens: 4, cache_creation_input_tokens: 3, cache_read_input_tokens: 2 }
    const first = Buffer.from(
      'data: ' +
        JSON.stringify({ type: 'message_start', message: { usage } }) +
        '\r\n\r\n' +
        'data: {"type":"message_delta","usage":{"output_tokens":4}}\r\n\r\ndata: {"type":"message_',
    )
    upstream.enqueue(first)
    expect((await reader.read()).value).toEqual(first)
    expect(charges).toEqual([])
    const stop = Buffer.from('stop"}\r\n\r\n')
    upstream.enqueue(stop)
    expect((await reader.read()).value).toEqual(stop)
    expect.soft(charges).toEqual([{ inputTokens: 9, outputTokens: 4 }])
    if (end === 'cancel') await reader.cancel()
    else if (end === 'error') {
      upstream.error(new Error('interrupted'))
      await expect(reader.read()).rejects.toThrow('interrupted')
    } else {
      upstream.enqueue(Buffer.from('data: {"type":"message_stop"}\n\n'))
      upstream.close()
      await reader.read()
      await reader.closed
    }
    expect(charges).toEqual([{ inputTokens: 9, outputTokens: 4 }])
  },
)
