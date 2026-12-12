import { assert, expect, it } from 'vitest'
import { anthropicForwarder } from './anthropic-forwarder.js'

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
