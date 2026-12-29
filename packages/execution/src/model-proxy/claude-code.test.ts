import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { expect, it, onTestFinished } from 'vitest'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { anthropicTurn } from '../test-utils/scripted-model.js'
import { createModelProxy } from './run.js'

const route = {
  agent: 'claude-code',
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  effort: 'low',
} as const
const betas = [
  'claude-code-20250219',
  'interleaved-thinking-2025-05-14',
  'context-management-2025-06-27',
  'thinking-token-count-2026-05-13',
  'effort-2025-11-24',
  'thinking-display-updates-2026-08-18',
].join(',')
const body = {
  model: route.model,
  max_tokens: 100,
  stream: true,
  output_config: { effort: 'low' },
  tools: [{ name: 'Read' }, { name: 'Edit' }],
}
const oauth = 'sk-ant-oat01-test-subscription'

function setup(allowed = true) {
  const storage = openSqliteStorage()
  onTestFinished(() => storage.close())
  const audit = storage.ports.execution.modelAudit
  const access = { apiKey: 'org-key', effort: true, inputLimit: 1000 }
  const checks: unknown[] = []
  const usage: unknown[] = []
  const calls: Request[] = []
  const proxy = createModelProxy({
    model: 'unused',
    provider: 'anthropic',
    apiKey: 'unused',
    routes: async () => access,
    budget: {
      requiresInputBound: () => false,
      check: call => {
        checks.push(call)
        return { allowed }
      },
      record: row => usage.push(row),
    },
    audit,
    socketRoot: tmpdir(),
    ttlMs: 30_000,
    transport: async (url, init) => {
      const call = new Request(url, init)
      calls.push(call)
      return call.url.endsWith('count_tokens')
        ? Response.json({ input_tokens: 9 })
        : anthropicTurn(route.model, { text: 'socket reply' })
    },
  })
  async function open(target: Parameters<typeof proxy.open>[0] = route) {
    const lease = await proxy.open(target)
    onTestFinished(() => lease.close())
    lease.activate('job', { id: 'run', generation: 3 })
    return (over: object = {}, beta = betas, token = lease.token) =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          {
            socketPath: lease.socket.hostPath,
            method: 'POST',
            path: '/v1/messages?beta=true',
            headers: { 'x-api-key': token, 'anthropic-beta': beta },
          },
          res => {
            res
              .on('error', reject)
              .resume()
              .on('end', () => resolve(res.statusCode!))
          },
        )
        req.on('error', reject).end(JSON.stringify({ ...body, ...over }))
      })
  }
  return { open, calls, access, checks, usage, audit }
}

it('admits the pinned Claude Code betas on its own lease and accounts for one generation', async () => {
  const { open, calls, checks, usage, audit } = setup()
  const generate = await open()
  expect(await generate()).toBe(200)
  expect(calls.map(c => c.url)).toEqual([
    'https://api.anthropic.com/v1/messages/count_tokens',
    'https://api.anthropic.com/v1/messages?beta=true',
  ])
  for (const call of calls) {
    expect(call.headers.get('authorization')).toBe('Bearer org-key')
    expect(call.headers.get('anthropic-beta')).toBe(betas)
    expect(await call.text()).not.toContain('org-key')
  }
  const identity = { jobId: 'job', runId: 'run', model: route.model, provider: route.provider }
  expect(checks).toEqual([{ ...identity, promptTokens: 9, maxOutputTokens: 100 }])
  expect(usage).toMatchObject([{ ...identity, inputTokens: 10, outputTokens: 5 }])
  const rows = await audit.rows()
  expect(rows).toMatchObject([{ job: 'job', run: 'run', generation: 3, outcome: 'forward' }])
  expect(JSON.stringify(rows)).not.toContain('org-key')
})

it('refuses another agent’s betas, route changes and non-local tools before forwarding', async () => {
  const { open, calls, audit } = setup()
  const pi = await open({ ...route, agent: 'pi' })
  expect(await pi()).toBe(403)
  const generate = await open()
  expect(await generate({}, 'fine-grained-tool-streaming-2025-05-14')).toBe(403)
  expect(await generate({}, betas + ',unapproved')).toBe(403)
  for (const over of [
    { model: 'claude-other' },
    { provider: 'openai' },
    { output_config: { effort: 'high' } },
    { fallbacks: [] },
    { mcp_servers: [] },
    { tools: [{ type: 'web_search_20250305' }] },
  ])
    expect(await generate(over)).toBe(403)
  expect((await audit.rows()).map(row => row.outcome)).toEqual(Array(9).fill('refused-provider'))
  expect(await generate({}, betas, 'wrong')).toBe(403)
  expect((await audit.rows()).at(-1)?.outcome).toBe('rejected-capability')
  expect(calls).toEqual([])
})

it('rejects a non-Anthropic route', async () => {
  const { open } = setup()
  await expect(open({ ...route, provider: 'openai' })).rejects.toThrow()
})

it('allows the pinned defaults on Sonnet and on Haiku without reasoning effort', async () => {
  const { open, access } = setup()
  const sonnet = await open({ ...route, effort: undefined })
  expect(await sonnet({ output_config: { effort: 'high' } })).toBe(200)
  access.effort = false
  const model = 'claude-haiku-4-5'
  const haiku = await open({ ...route, model, effort: undefined })
  expect(
    await haiku({ model, output_config: undefined }, betas.replace('effort-2025-11-24,', '')),
  ).toBe(200)
})

it('rejects a subscription at open and after credential rotation', async () => {
  const { open, calls, access, audit } = setup()
  const generate = await open()
  access.apiKey = oauth
  await expect(open()).rejects.toThrow()
  expect(await generate()).toBe(403)
  expect(await audit.rows()).toMatchObject([{ outcome: 'refused-provider' }])
  expect(calls).toEqual([])
})

it('audits an exhausted budget without generating or billing', async () => {
  const { open, calls, usage, audit } = setup(false)
  const generate = await open()
  expect(await generate()).toBe(403)
  expect(await audit.rows()).toMatchObject([{ outcome: 'refused-budget' }])
  expect(calls.map(c => c.url)).toEqual(['https://api.anthropic.com/v1/messages/count_tokens'])
  expect(usage).toEqual([])
})
