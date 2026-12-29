import { request, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { text } from 'node:stream/consumers'
import { createModelProxy } from '@learnn/execution'
import { responsesTurn } from '@learnn/execution/test-utils'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { budgetStatus, createBudget, setLimit, setTariff } from '../budget/index.js'
import { ProxyAuditStore, openTestDb, sessionStore } from '@learnn/storage-sqlite'

const config = {
  socketRoot: tmpdir(),
  apiKey: 'service-fixture',
  model: 'claude',
  provider: 'anthropic',
  ttlMs: 10000,
}
const context = { runId: 'run1', jobId: 'job1', now: new Date('2026-03-10T10:00:00Z') }

// The proxy stamps usage with the real clock: align it with the ledger's.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: context.now })
})
afterEach(() => {
  vi.useRealTimers()
})
const prompt = {
  model: config.model,
  system: 'Answer briefly.',
  messages: [{ role: 'user', content: 'hello' }],
  tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }],
}
const body = { ...prompt, max_tokens: 5 }
const countPath = '/v1/messages/count_tokens'
const modelPath = '/v1/models/' + config.model
const usage = { input_tokens: 4, cache_creation_input_tokens: 3, cache_read_input_tokens: 2 }
const reply = { usage: { ...usage, output_tokens: 2 } }

async function setup(
  generate = () => Response.json(reply),
  count = () => Response.json({ input_tokens: 10 }),
  modelInfo = () => Response.json({ id: config.model, max_input_tokens: 10 }),
  options: { provider: string | undefined } = config,
) {
  const db = openTestDb()
  const budget = createBudget({ store: sessionStore(db), now: () => context.now })
  await setTariff(sessionStore(db), config.model, { inputMicroPerToken: 1, outputMicroPerToken: 2 })
  const paths: string[] = []
  const counts: Request[] = []
  const proxy = createModelProxy({
    ...config,
    provider: options.provider,
    audit: new ProxyAuditStore(db),
    budget,
    transport: async (input, init) => {
      const req = new Request(input, init)
      const path = new URL(req.url).pathname
      paths.push(path)
      if (path === modelPath) return modelInfo()
      if (path !== countPath) return generate()
      counts.push(req)
      return count()
    },
  })
  const lease = await proxy.open()
  onTestFinished(async () => {
    await lease.close()
    db.close()
  })
  lease.activate(context.jobId, { id: context.runId, generation: 1 })
  function post(payload: object = body) {
    return new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(
        {
          socketPath: lease.socket.hostPath,
          path: '/v1/messages?beta=true',
          method: 'POST',
          headers: { 'x-api-key': lease.token },
        },
        resolve,
      )
      req.on('error', reject).end(JSON.stringify(payload))
    })
  }
  return { db, post, paths, counts, status: () => budgetStatus(sessionStore(db), context) }
}

it('requires a budget even when a caller omits it at runtime', async () => {
  const db = openTestDb()
  onTestFinished(() => {
    db.close()
  })
  // @ts-expect-error Exercise a misconfigured JavaScript caller.
  expect(() => createModelProxy({ ...config, audit: new ProxyAuditStore(db) })).toThrow(/budget/i)
})

it('blocks an estimated 20 µ$ call that can spend 21 on the configured model', async () => {
  const { db, post, paths, status } = await setup(
    () => Response.json({ usage: { input_tokens: 11, output_tokens: 5 } }),
    undefined,
    () => Response.json({ id: config.model, max_input_tokens: 11 }),
  )
  await setLimit(sessionStore(db), 'run', 20)
  const response = await post({ ...body, max_input_tokens: 10 })
  await text(response)
  expect(response.statusCode).toBe(403)
  expect(paths).toEqual([countPath, modelPath])
  expect((await status()).used.run).toBe(0)
  expect((await status()).blocks).toMatchObject([{ scope: 'run:run1' }])
})

it.each([null, 0, 9, 10.1, '10', Number.MAX_SAFE_INTEGER + 1])(
  'refuses a capped prompt without a usable input ceiling (%j)',
  async max_input_tokens => {
    const { db, post, paths, status } = await setup(undefined, undefined, () =>
      Response.json({ id: config.model, max_input_tokens }),
    )
    await setLimit(sessionStore(db), 'day', 100)
    expect((await post()).statusCode).toBe(403)
    expect(paths).toEqual([countPath, modelPath])
    expect((await status()).blocks[0]?.reason).toMatch(/input/i)
  },
)

it('allows an exact fit, charges actual JSON usage and checks the next request again', async () => {
  const { db, post, paths, counts, status } = await setup()
  await setLimit(sessionStore(db), 'run', 20) // 10 input + 5 × 2 output
  const response = await post()
  expect(response.statusCode).toBe(200)
  expect(await text(response)).toBe(JSON.stringify(reply))
  expect((await status()).used).toEqual({ run: 13, job: 13, day: 13 })
  expect((await post()).statusCode).toBeGreaterThanOrEqual(400)
  expect(paths).toEqual([countPath, modelPath, '/v1/messages', countPath, modelPath])
  expect(counts[0]?.headers.get('authorization')).toBe('Bearer ' + config.apiKey)
  expect(await counts[0]?.json()).toEqual(prompt)
  expect((await status()).used.run).toBe(13)
})

it('forwards two generations then refuses the third against the same run budget', async () => {
  const { db, post, paths, status } = await setup()
  await setLimit(sessionStore(db), 'run', 35) // Each generation checks 20 and spends 13.
  for (let i = 0; i < 2; i++) {
    const response = await post()
    expect(response.statusCode).toBe(200)
    expect(await text(response)).toBe(JSON.stringify(reply))
  }
  expect((await post()).statusCode).toBe(403)
  const allowed = [countPath, modelPath, '/v1/messages']
  expect(paths).toEqual([...allowed, ...allowed, countPath, modelPath])
  expect((await status()).used.run).toBe(26)
})

it('rechecks the run balance after the other request on this lease settles', async () => {
  const stream = new TransformStream<Uint8Array, Uint8Array>()
  const writer = stream.writable.getWriter()
  let requests = 0
  let generations = 0
  const { db, post, status } = await setup(
    () =>
      ++generations === 1
        ? new Response(stream.readable, { headers: { 'content-type': 'text/event-stream' } })
        : Response.json({ usage: { input_tokens: 10, output_tokens: 5 } }),
    () => {
      requests++
      return Response.json({ input_tokens: 10 })
    },
  )
  await setLimit(sessionStore(db), 'run', 20)
  const first = post({ ...body, stream: true })
  await writer.write(
    Buffer.from('data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n'),
  )
  const response = await first
  expect(response.statusCode).toBe(200)
  const wire = text(response)
  const second = post()
  await new Promise(resolve => setImmediate(resolve))
  expect.soft(generations).toBe(1)
  expect.soft(requests).toBe(1)
  await writer.write(
    Buffer.from(
      'data: {"type":"message_delta","usage":{"output_tokens":5}}\n\ndata: {"type":"message_stop"}\n\n',
    ),
  )
  const next = await second
  await text(next)
  await writer.close()
  await wire
  expect.soft(next.statusCode).toBe(403)
  expect(requests).toBe(2)
  expect((await status()).used).toEqual({ run: 20, job: 20, day: 20 })
  expect((await status()).blocks).toMatchObject([{ scope: 'run:run1' }])
})

it('blocks one micro-dollar over using the service count, without generating or charging', async () => {
  const { db, post, paths, status } = await setup()
  await setLimit(sessionStore(db), 'job', 19)
  const response = await post({ ...body, input_tokens: 0, promptTokens: 0 })
  expect(response.statusCode).toBeGreaterThanOrEqual(400)
  expect(response.statusCode).toBeLessThan(500)
  expect(paths).toEqual([countPath, modelPath])
  expect((await status()).used).toEqual({ run: 0, job: 0, day: 0 })
  expect((await status()).blocks).toMatchObject([{ scope: 'job:job1' }])
  expect(db.prepare('SELECT outcome FROM model_proxy_audit').all()).toEqual([
    { outcome: 'refused-budget' },
  ])
})

it.each([undefined, 0, -1, 1.5, '5', Number.MAX_SAFE_INTEGER + 1])(
  'rejects max_tokens %j before contacting the provider',
  async max_tokens => {
    const { post, paths } = await setup()
    expect((await post({ ...body, max_tokens })).statusCode).toBe(400)
    expect(paths).toEqual([])
  },
)

it.each([undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  'fails closed on an invalid provider count %j',
  async input_tokens => {
    const { post, paths } = await setup(undefined, () => Response.json({ input_tokens }))
    expect((await post()).statusCode).toBe(502)
    expect(paths).toEqual([countPath])
  },
)

it('does not generate when the token-count request fails', async () => {
  const { post, paths } = await setup(undefined, () => new Response(null, { status: 503 }))
  expect((await post()).statusCode).toBe(502)
  expect(paths).toEqual([countPath])
})

it('rejects a provider override before sending the prompt for counting', async () => {
  const { post, paths } = await setup()
  expect((await post({ ...body, provider: 'other' })).statusCode).toBe(403)
  expect(paths).toEqual([])
})

it('does not charge a rejected generation', async () => {
  const { post, status, paths } = await setup(() => Response.json(reply, { status: 429 }))
  expect((await post()).statusCode).toBeGreaterThanOrEqual(400)
  expect(paths).toContain('/v1/messages')
  expect((await status()).used).toEqual({ run: 0, job: 0, day: 0 })
})

it('relays split SSE before EOF and charges cached input and final cumulative output once', async () => {
  const stream = new TransformStream<Uint8Array, Uint8Array>()
  const writer = stream.writable.getWriter()
  const { post, status } = await setup(
    () => new Response(stream.readable, { headers: { 'content-type': 'text/event-stream' } }),
  )
  const start = { type: 'message_start', message: { usage: { ...usage, output_tokens: 1 } } }
  const first = 'event: message_start\ndata: ' + JSON.stringify(start) + '\n\n'
  const tail = [
    { type: 'message_delta', usage: { output_tokens: 2 } },
    { type: 'message_delta', usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ]
    .map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
    .join('')
  const pending = post({ ...body, stream: true })
  await writer.write(Buffer.from(first.slice(0, 40)))
  await writer.write(Buffer.from(first.slice(40)))
  const response = await pending
  expect(response.headers['content-type']).toBe('text/event-stream')
  const wire = text(response)
  await writer.write(Buffer.from(tail))
  await writer.close()
  expect(await wire).toBe(first + tail)
  expect((await status()).used).toEqual({ run: 17, job: 17, day: 17 })
})

it('bills proxy usage to the provider month and refuses the call over its cap', async () => {
  const { db, post, paths } = await setup()
  const store = sessionStore(db)
  await store.setProviderCap('openai', 0)
  await store.setProviderCap('anthropic', 20) // Worst case: 10 input + 5 output at 2.
  const first = await post()
  await text(first)
  expect(first.statusCode).toBe(200)
  expect(await store.providerMonths('2026-03')).toEqual([
    { provider: 'anthropic', used: 13, cap: 20 },
    { provider: 'openai', used: 0, cap: 0 },
  ])
  const second = await post()
  await text(second)
  expect(second.statusCode).toBe(403)
  expect(paths.filter(path => path === '/v1/messages')).toHaveLength(1)
  expect(await store.activeBlocks('2026-03-10')).toMatchObject([
    { scope: 'month:2026-03:anthropic' },
  ])
})

it('refuses a model without a provider and never forwards it', async () => {
  const { db, post, paths, status } = await setup(undefined, undefined, undefined, {
    provider: undefined,
  })
  expect((await post()).statusCode).toBe(403)
  expect(paths).toEqual([countPath])
  expect((await status()).blocks).toMatchObject([{ reason: 'no provider for model claude' }])
  expect(db.prepare('SELECT outcome FROM model_proxy_audit').all()).toEqual([
    { outcome: 'refused-budget' },
  ])
})

const routed = { model: 'gpt-x', max_output_tokens: 5, input: [], stream: true }

/** A run of an environment on `provider`, whose model takes prompts of at most 10 tokens. */
async function setupRoute(provider: 'openai' | 'openrouter', isOn = () => true) {
  const db = openTestDb()
  const store = sessionStore(db)
  const generations: string[] = []
  const proxy = createModelProxy({
    ...config,
    audit: new ProxyAuditStore(db),
    budget: createBudget({ store, now: () => context.now }),
    routes: async () => (isOn() ? { apiKey: 'service-fixture', inputLimit: 10 } : undefined),
    transport: async input => {
      generations.push(String(input))
      return responsesTurn('gpt-x', { text: 'hi' }) // Reports 10 in, 5 out.
    },
  })
  const lease = await proxy.open({ provider, model: 'gpt-x' })
  onTestFinished(async () => {
    await lease.close()
    db.close()
  })
  lease.activate(context.jobId, { id: context.runId, generation: 1 })
  const post = async (payload: object = routed) => {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const headers = { authorization: `Bearer ${lease.token}` }
      const target = { socketPath: lease.socket.hostPath, path: '/v1/responses', method: 'POST' }
      request({ ...target, headers }, resolve)
        .on('error', reject)
        .end(JSON.stringify(payload))
    })
    await text(response)
    return response.statusCode
  }
  const outcomes = () =>
    db
      .prepare('SELECT outcome FROM model_proxy_audit ORDER BY id')
      .all()
      .map(row => (row as { outcome: string }).outcome)
  const price = () => setTariff(store, 'gpt-x', { inputMicroPerToken: 1, outputMicroPerToken: 2 })
  return { store, post, generations, outcomes, price, status: () => budgetStatus(store, context) }
}

describe.each(['openai', 'openrouter'] as const)('a pi run on %s', provider => {
  it('allows an exact fit, charges it once and refuses the next request', async () => {
    const { store, post, generations, outcomes, price, status } = await setupRoute(provider)
    await price()
    await setLimit(store, 'run', 20) // 10 input + 5 × 2 output
    expect(await post()).toBe(200)
    expect((await status()).used).toEqual({ run: 20, job: 20, day: 20 })
    expect(await store.providerMonths('2026-03')).toMatchObject([{ provider, used: 20 }])
    expect(await post()).toBe(403)
    expect(generations).toHaveLength(1)
    expect(outcomes()).toEqual(['forward', 'refused-budget'])
  })

  it('refuses without a charge: over the limit, over the month, no tariff', async () => {
    const { store, post, generations, price, status } = await setupRoute(provider)
    expect(await post()).toBe(403) // No tariff.
    await price()
    await setLimit(store, 'day', 19)
    expect(await post({ ...routed, input_tokens: 0 })).toBe(403) // Not a field pi sends.
    expect(await post()).toBe(403)
    await setLimit(store, 'day', 100)
    await store.setProviderCap(provider, 19)
    expect(await post()).toBe(403)
    expect(generations).toEqual([])
    expect((await status()).used).toEqual({ run: 0, job: 0, day: 0 })
  })

  it('refuses the next request once an admin switches the provider off', async () => {
    let on = true
    const { post, generations, outcomes, price } = await setupRoute(provider, () => on)
    await price()
    expect(await post()).toBe(200)
    on = false
    expect(await post()).toBe(403)
    expect(generations).toHaveLength(1)
    expect(outcomes()).toEqual(['forward', 'refused-provider'])
  })
})
