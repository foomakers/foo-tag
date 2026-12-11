import { expect, it, vi } from 'vitest'
import { anthropicForwarder } from './anthropic-forwarder.js'

it('injects the service key at the SDK transport and returns the open SSE stream', async () => {
  const stream = new TransformStream()
  const transport = vi.fn(
    async () => new Response(stream.readable, { headers: { 'content-type': 'text/event-stream' } }),
  )
  const forward = anthropicForwarder('service-only', transport)
  const body = { model: 'claude', stream: true, messages: [] }
  const response = await forward(body, 'tools-test', new AbortController().signal)
  const [url, options] = transport.mock.calls[0]!
  expect(String(url)).toBe('https://api.anthropic.com/v1/messages?beta=true')
  expect(new Headers(options.headers).get('authorization')).toBe('Bearer service-only')
  expect(new Headers(options.headers).get('anthropic-beta')).toBe('tools-test')
  expect(JSON.parse(options.body)).toEqual(body)
  expect(options.redirect).toBe('error')
  expect(response.body).toBe(stream.readable)
  await response.body?.cancel()
})
