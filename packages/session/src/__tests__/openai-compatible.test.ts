import { inspect } from 'node:util'
import { afterEach, describe, it, expect, vi } from 'vitest'
import type { Effort } from '@learnn/shared'
import { BudgetRefusal, generateReply } from '../coordinator.js'
import type { Budget } from '../budget/index.js'
import { OpenAiCompatibleClient } from '../providers/openai-compatible.js'
import { fakeModelTransport, type TransportScript } from '../test-utils/index.js'

const KEY = 'sk-test-secret-0123456789abcdef'
const run = { runId: 'run-1', jobId: 'job-1' }
const urls = {
  openai: 'https://api.openai.com/v1/responses',
  openrouter: 'https://openrouter.ai/api/v1/responses',
}
const providers = ['openai', 'openrouter'] as const

const message = (...parts: object[]) => ({ type: 'message', content: parts })
const text = (t: string) => ({ type: 'output_text', text: t })
const ok = (output: object[], extra: object = {}) => ({
  status: 'completed',
  output,
  error: null,
  incomplete_details: null,
  usage: { input_tokens: 11, output_tokens: 5 },
  ...extra,
})
const hello = ok([message(text('hello'))])

function fakeBudget() {
  return {
    requiresInputBound: vi.fn(async () => false),
    check: vi.fn(async () => ({ allowed: true as const, worstCase: 1 })),
    record: vi.fn(async () => 1),
  } satisfies Budget
}

function setup(
  script: TransportScript,
  over: {
    id?: (typeof providers)[number]
    model?: { supportsEffort?: boolean; effort?: Effort; inputLimit?: number | undefined }
    budget?: Budget
  } = {},
) {
  const transport = fakeModelTransport(script)
  const budget = over.budget ?? fakeBudget()
  const model = { id: 'm-1', inputLimit: 1000, ...over.model }
  const client = new OpenAiCompatibleClient(
    { id: over.id ?? 'openai', apiKey: KEY, fetch: transport.fetch },
    model,
    budget,
    run,
  )
  return { client, budget, calls: transport.calls }
}

afterEach(() => vi.restoreAllMocks())

describe.each(providers)('OpenAiCompatibleClient request (%s)', id => {
  it('posts the exact request', async () => {
    const { client, calls } = setup({ json: hello }, { id })
    await expect(client.complete('hi')).resolves.toBe('hello')
    expect(calls).toHaveLength(1)
    const [{ url, init, body }] = calls
    expect(url).toBe(urls[id])
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    const headers = new Headers(init.headers)
    expect(headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(headers.get('content-type')).toBe('application/json')
    expect(body).toEqual({ model: 'm-1', input: 'hi', max_output_tokens: 1024, store: false })
  })

  const sys = { maxOutputTokens: 256, system: 's' }
  it.each([
    { name: 'system given', options: sys, extra: { instructions: 's' }, cap: 256 },
    { name: 'supported, unset', model: { supportsEffort: true }, cap: 4096 },
    {
      name: 'supported, high',
      model: { supportsEffort: true, effort: 'high' },
      extra: { reasoning: { effort: 'high' } },
      cap: 8192,
    },
    { name: 'unsupported, given', model: { effort: 'high' }, cap: 1024 },
    {
      name: 'supported, base 256',
      options: sys,
      model: { supportsEffort: true, effort: 'low' },
      extra: { instructions: 's', reasoning: { effort: 'low' } },
      cap: 1280,
    },
  ] as { name: string; options?: typeof sys; model?: object; extra?: object; cap: number }[])(
    'body: $name',
    async ({ options, model, extra, cap }) => {
      const { client, calls } = setup({ json: hello }, { id, model })
      await client.complete('hi', undefined, options)
      expect(calls[0].body).toEqual({
        model: 'm-1',
        input: 'hi',
        store: false,
        max_output_tokens: cap,
        ...extra,
      })
    },
  )

  it('checks the bound with inputLimit, records usage once', async () => {
    const { client, budget } = setup({ json: hello }, { id })
    await client.complete('hi')
    expect(budget.check).toHaveBeenCalledWith({
      ...run,
      provider: id,
      model: 'm-1',
      promptTokens: 1000,
      maxOutputTokens: 1024,
    })
    expect(budget.record).toHaveBeenCalledExactlyOnceWith({
      ...run,
      provider: id,
      model: 'm-1',
      inputTokens: 11,
      outputTokens: 5,
    })
  })
})

describe('OpenAiCompatibleClient response', () => {
  it('joins output_text parts and ignores reasoning', async () => {
    const out = ok([{ type: 'reasoning', summary: [] }, message(text('a'), text('b'))])
    const { client } = setup({ json: out })
    await expect(client.complete('hi')).resolves.toBe('ab')
  })

  it('returns partial text when incomplete', async () => {
    const out = ok([message(text('part'))], {
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
    })
    const { client } = setup({ json: out })
    await expect(client.complete('hi')).resolves.toBe('part')
  })

  it.each([
    ['missing', undefined],
    ['invalid', { input_tokens: 'x', output_tokens: -1 }],
  ])('records the checked worst case when usage is %s', async (_n, usage) => {
    const { client, budget } = setup({ json: { ...hello, usage } })
    await client.complete('hi')
    expect(budget.record).toHaveBeenCalledExactlyOnceWith({
      ...run,
      provider: 'openai',
      model: 'm-1',
      inputTokens: 1000,
      outputTokens: 1024,
    })
  })

  it('refuses a missing inputLimit under a real cap without a request', async () => {
    const budget = fakeBudget()
    budget.check.mockResolvedValue({
      allowed: false,
      block: { id: 1, type: 'budget', binding: 'run', reason: 'over' },
    } as never)
    const { client, calls } = setup({ json: hello }, { budget, model: { inputLimit: undefined } })
    await expect(client.complete('hi')).rejects.toBeInstanceOf(BudgetRefusal)
    expect(budget.check).toHaveBeenCalledWith(expect.objectContaining({ promptTokens: null }))
    expect(calls).toHaveLength(0)
  })

  it('has no memoryReply', () => {
    expect(setup({ json: hello }).client.memoryReply).toBeUndefined()
  })
})

const failures: [string, TransportScript][] = [
  ['empty text', { json: ok([message(text(''))]) }],
  ['refusal only', { json: ok([message({ type: 'refusal', refusal: 'no' })]) }],
  ['status failed', { json: ok([], { status: 'failed' }) }],
  ['200 error object', { json: { error: { code: 'x', message: 'bad' } } }],
  [
    '200 top-level error',
    { json: ok([message(text('t'))], { error: { code: 'x', message: 'm' } }) },
  ],
  ['non-JSON body', { status: 200, body: '<html>' }],
  ['401', { status: 401, body: '{"error":"nope"}' }],
  ['429', { status: 429, body: 'slow down' }],
  ['500', { status: 500, body: 'boom' }],
  ['network error', { throws: new TypeError('fetch failed') }],
]

describe.each(providers)('OpenAiCompatibleClient failures (%s)', id => {
  it.each(failures)('%s rejects once, no retry, generateReply not ok', async (_n, script) => {
    const { client, calls } = setup(script, { id })
    await expect(client.complete('hi')).rejects.toThrow()
    expect(calls).toHaveLength(1)
    await expect(generateReply(client, 'hi')).resolves.toEqual({ ok: false })
  })

  it.each([401, 429, 500])('message has provider id and status %i', async status => {
    const { client } = setup({ status, body: 'x' }, { id })
    await expect(client.complete('hi')).rejects.toThrow(
      new RegExp(`${id}.*${status}|${status}.*${id}`),
    )
  })

  it.each([
    ['has no usable text', ok([message(text(''))])],
    ['reports a failed generation', ok([], { status: 'failed', error: { code: 'x' } })],
  ])('keeps the usage when a 200 %s', async (_n, json) => {
    const { client, budget } = setup({ json }, { id })
    await expect(client.complete('hi')).rejects.toThrow()
    expect(budget.record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ inputTokens: 11, outputTokens: 5 }),
    )
  })

  it('rejects on an aborted signal', async () => {
    const { client, calls } = setup({ hang: true }, { id })
    const controller = new AbortController()
    const pending = client.complete('hi', controller.signal)
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(calls.length).toBeLessThanOrEqual(1)
  })

  it('times out after 120 s', async () => {
    const timeout = new AbortController()
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
    const { client, calls } = setup({ hang: true }, { id })
    const pending = client.complete('hi')
    timeout.abort(new DOMException('timeout', 'TimeoutError'))
    await expect(pending).rejects.toThrow()
    expect(spy).toHaveBeenCalledWith(120_000)
    expect(calls).toHaveLength(1)
  })
})

describe('OpenAiCompatibleClient key secrecy', () => {
  const leaks: [string, TransportScript][] = [
    ['body echoes key', { status: 401, body: `bad key ${KEY}` }],
    ['body echoes sk token', { status: 401, body: 'bad key sk-other-ABCDEFGHIJKLMNOP' }],
    ['JSON body echoes key', { json: { error: { message: `Bearer ${KEY}` } }, status: 401 }],
    ['transport error echoes key', { throws: new Error(`connect ${KEY}`) }],
    ['transport cause echoes key', { throws: new Error('x', { cause: new Error(KEY) }) }],
    ['transport sk cause', { throws: new Error('x', { cause: 'sk-other-ABCDEFGHIJKLMNOP' }) }],
  ]

  it.each(leaks)('%s never reaches the error', async (_n, script) => {
    const { client } = setup(script)
    const error = (await client.complete('hi').catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(Error)
    const seen = [
      error.message,
      String(error.cause ?? ''),
      inspect(error.cause, { depth: 5 }),
      error.stack,
      JSON.stringify(error),
      inspect(error, { depth: 5 }),
    ].join('\n')
    expect(seen).not.toContain(KEY)
    expect(seen).not.toMatch(/sk-[A-Za-z0-9_-]{8,}/)
  })

  it('is not visible through inspect or JSON of the client', () => {
    const { client } = setup({ json: hello })
    expect(inspect(client, { depth: 5, showHidden: true })).not.toContain(KEY)
    expect(JSON.stringify(client)).not.toContain(KEY)
  })
})
