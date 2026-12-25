import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Budget } from '@learnn/session'
import type { Effort, ModelEntry } from '@learnn/shared'
import { modelClientFor } from '../model-client.js'

const config = {
  anthropic: { apiKey: 'key-anthropic', model: 'claude-default' },
  openai: { apiKey: 'key-openai' },
  openrouter: { apiKey: 'key-openrouter' },
}
const run = { runId: 'run-1', jobId: 'job-1' }
const claude: ModelEntry = { id: 'claude-a', provider: 'anthropic', effort: true }
const urls = {
  openai: 'https://api.openai.com/v1/responses',
  openrouter: 'https://openrouter.ai/api/v1/responses',
}

function setup(choice: { model: ModelEntry; effort?: Effort }) {
  const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = []
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const { url, headers } = new Request(input, init)
    requests.push({ url, headers, body: JSON.parse(String(init.body)) })
    if (url.endsWith('/count_tokens')) return Response.json({ input_tokens: 10 })
    if (url.endsWith('/v1/messages'))
      return Response.json({
        content: [{ type: 'text', text: 'hello' }],
        usage: { input_tokens: 10, output_tokens: 2 },
      })
    return Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'hello' }] }],
      usage: { input_tokens: 10, output_tokens: 2 },
    })
  })
  const budget = {
    requiresInputBound: vi.fn(async () => false),
    check: vi.fn(async () => ({ allowed: true as const, worstCase: 1 })),
    record: vi.fn(async () => 1),
  } satisfies Budget
  const { apiKey } = config[choice.model.provider]
  return { client: modelClientFor(apiKey, choice, budget, run), budget, requests }
}

afterEach(() => vi.unstubAllGlobals())

describe('modelClientFor anthropic', () => {
  it('sends the chosen model and effort to Anthropic', async () => {
    const { client, budget, requests } = setup({ model: claude, effort: 'high' })
    await expect(client.complete('hi')).resolves.toBe('hello')
    expect(requests.map(r => r.url)).toEqual([
      'https://api.anthropic.com/v1/messages/count_tokens',
      'https://api.anthropic.com/v1/messages',
    ])
    expect(requests[1]?.headers.get('authorization')).toBe('Bearer key-anthropic')
    expect(requests[1]?.body).toMatchObject({
      model: 'claude-a',
      output_config: { effort: 'high' },
    })
    expect(budget.check).toHaveBeenCalledWith(
      expect.objectContaining({ ...run, model: 'claude-a', provider: 'anthropic' }),
    )
    expect(client.memoryReply).toBeTypeOf('function')
  })

  it('sends no output_config without an effort', async () => {
    const { client, requests } = setup({ model: claude })
    await client.complete('hi')
    expect(requests[1]?.body).toMatchObject({ model: 'claude-a', max_tokens: 1024 })
    expect(requests[1]?.body).not.toHaveProperty('output_config')
  })
})

describe.each(['openai', 'openrouter'] as const)('modelClientFor %s', provider => {
  const model: ModelEntry = { id: 'm-1', provider, inputLimit: 1000, effort: true }

  it('sends the chosen model and effort with the provider key', async () => {
    const { client, budget, requests } = setup({ model, effort: 'low' })
    await expect(client.complete('hi')).resolves.toBe('hello')
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe(urls[provider])
    expect(requests[0]?.headers.get('authorization')).toBe(`Bearer key-${provider}`)
    expect(requests[0]?.body).toMatchObject({
      model: 'm-1',
      reasoning: { effort: 'low' },
      max_output_tokens: 2048,
    })
    expect(budget.check).toHaveBeenCalledWith(
      expect.objectContaining({ ...run, model: 'm-1', provider, promptTokens: 1000 }),
    )
    expect(client.memoryReply).toBeUndefined()
  })

  it.each([
    { name: 'reserves reasoning when the effort is unset', effort: true, cap: 4096 },
    { name: 'keeps the base cap without effort support', effort: false, cap: 1024 },
  ])('$name', async ({ effort, cap }) => {
    const { client, requests } = setup({ model: { ...model, effort } })
    await client.complete('hi')
    expect(requests[0]?.body).toMatchObject({ max_output_tokens: cap })
    expect(requests[0]?.body).not.toHaveProperty('reasoning')
  })
})
