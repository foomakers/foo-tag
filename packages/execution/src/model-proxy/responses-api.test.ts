import { describe, expect, it } from 'vitest'
import { responsesApi, responsesForwarder } from './responses-api.js'

const body = {
  model: 'gpt-x',
  input: [{ role: 'user', content: 'hi' }],
  stream: true,
  store: false,
  max_output_tokens: 100,
  tools: [{ type: 'function', name: 'read' }],
  reasoning: { effort: 'low', summary: 'auto' },
  include: ['reasoning.encrypted_content'],
}
const route = { provider: 'openai', model: 'gpt-x', effort: 'low' } as const
const check = (over: object, expected = route as Parameters<typeof responsesApi>[0]) =>
  responsesApi(expected).validate({ body: { ...body, ...over }, beta: undefined })

describe('responsesApi', () => {
  it('accepts what pi sends and reads its output maximum', () => {
    expect(check({})).toEqual({ body, beta: undefined, maxOutputTokens: 100 })
    const calls = [
      { type: 'message', role: 'assistant', content: [] },
      { type: 'reasoning', id: 'rs_1' },
      { type: 'function_call', call_id: 'c', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c', output: 'x' },
    ]
    expect(check({ input: calls })).toMatchObject({ maxOutputTokens: 100 })
  })

  it.each([
    ['another model', { model: 'gpt-y' }],
    ['a fallback list', { models: ['gpt-x', 'gpt-y'] }],
    ['a provider choice', { provider: { order: ['other'] } }],
    ['another effort', { reasoning: { effort: 'high' } }],
    ['no effort', { reasoning: undefined }],
    ['a hosted tool', { tools: [{ type: 'web_search' }] }],
    ['tools inside the input', { input: [{ type: 'additional_tools', tools: [] }] }],
    ['a paid service tier', { service_tier: 'priority' }],
    ['a stored response', { store: true }],
    ['a background response', { background: true }],
    ['a previous response', { previous_response_id: 'resp_0' }],
  ])('refuses %s', (_name, over) => {
    expect(check(over)).toEqual({ error: 'refused-provider', status: 403 })
  })

  it('refuses an effort for a model that takes none', () => {
    const plain = { provider: 'openai', model: 'gpt-x' } as const
    expect(check({}, plain)).toEqual({ error: 'refused-provider', status: 403 })
    expect(check({ reasoning: undefined }, plain)).toMatchObject({ maxOutputTokens: 100 })
  })

  it.each([undefined, 0, -1, 1.5, '5'])('refuses the output maximum %j', max_output_tokens => {
    expect(check({ max_output_tokens })).toEqual({ error: 'invalid-request', status: 400 })
  })
})

const signal = new AbortController().signal

describe('responsesForwarder', () => {
  const setup = (answer: () => Response | Promise<Response>, provider = 'openai' as const) => {
    const sent: Request[] = []
    const forwarder = responsesForwarder(
      { provider, apiKey: 'service-key', inputLimit: 1000 },
      async (input, init) => {
        sent.push(new Request(input, init))
        return answer()
      },
    )
    return { sent, forwarder }
  }

  it.each([
    ['openai', 'https://api.openai.com/v1/responses'],
    ['openrouter', 'https://openrouter.ai/api/v1/responses'],
  ] as const)('sends %s the request with the service key', async (provider, url) => {
    const { sent, forwarder } = setup(() => new Response('ok'), provider as 'openai')
    expect(await (await forwarder.forward(body, undefined, signal)).text()).toBe('ok')
    const [request] = sent
    expect(request?.url).toBe(url)
    expect(request?.redirect).toBe('error')
    expect(request?.headers.get('authorization')).toBe('Bearer service-key')
    // A summary needs a verified organization; the encrypted reasoning is enough to continue.
    expect(await request?.json()).toEqual({ ...body, reasoning: { effort: 'low' } })
  })

  it('bounds the input with the configured ceiling, never with a sandbox count', async () => {
    const { sent, forwarder } = setup(() => new Response('ok'))
    expect(await forwarder.countTokens(body, undefined, signal)).toBe(1000)
    expect(await forwarder.inputBound('gpt-x', 1000, signal)).toBe(1000)
    expect(sent).toEqual([])
  })

  it('keeps keys out of the errors the sandbox reads', async () => {
    const leaky = `bad key service-key or ${['sk', 'proj', 'abc'].join('-')} for context length`
    const refused = setup(() => new Response(leaky, { status: 401 })).forwarder
    expect(await (await refused.forward(body, undefined, signal)).text()).toBe('')
    const { forwarder } = setup(() => new Response(leaky, { status: 400 }))
    const response = await forwarder.forward(body, undefined, signal)
    expect(response.status).toBe(400)
    expect(await response.text()).toBe('bad key [redacted] or [redacted] for context length')
  })
})
