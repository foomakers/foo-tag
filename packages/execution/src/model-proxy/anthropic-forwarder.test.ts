import { assert, expect, it, vi } from 'vitest'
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
    const record = vi.fn()
    const reader = trackUsage(response, record).body!.getReader()
    const usage = { input_tokens: 4, cache_creation_input_tokens: 3, cache_read_input_tokens: 2 }
    const first = Buffer.from(
      'data: ' +
        JSON.stringify({ type: 'message_start', message: { usage } }) +
        '\r\n\r\n' +
        'data: {"type":"message_delta","usage":{"output_tokens":4}}\r\n\r\ndata: {"type":"message_',
    )
    upstream.enqueue(first)
    expect((await reader.read()).value).toEqual(first)
    expect(record).not.toHaveBeenCalled()
    const stop = Buffer.from('stop"}\r\n\r\n')
    upstream.enqueue(stop)
    expect((await reader.read()).value).toEqual(stop)
    expect.soft(record).toHaveBeenCalledExactlyOnceWith({ inputTokens: 9, outputTokens: 4 })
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
    expect(record).toHaveBeenCalledExactlyOnceWith({ inputTokens: 9, outputTokens: 4 })
  },
)
