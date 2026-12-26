import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ModelProxyAudit } from '@learnn/shared'
import { expect, it, onTestFinished } from 'vitest'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import { piHost, runPi } from '../model-proxy/__tests__/real-pi.js'
import { modelCommand } from '../model-proxy/command.js'
import { createModelProxy } from '../model-proxy/run.js'
import { anthropicTurn, responsesTurn } from '../test-utils/index.js'
import { createEgressProxy } from '../egress-proxy/socket.js'
import { KEY, requester, setup } from './__tests__/harness.js'
import { createConnectorProxy } from './socket.js'

type Turn = Parameters<typeof anthropicTurn>[1]
type Setup = Awaited<ReturnType<typeof setup>>

const base = { environmentId: 'e1', agent: 'pi', setupScript: '', variables: [] } as const
const anthropic: SandboxSnapshot = { ...base, provider: 'anthropic', model: 'claude-opus-5-6' }
const openai: SandboxSnapshot = { ...base, provider: 'openai', model: 'gpt-x' }

/** The pinned pi behind the launcher, over the real sockets; `turns` scripts the model. */
async function runWith(
  s: Setup,
  snapshot: SandboxSnapshot,
  turns: (Turn | (() => Promise<Turn>))[],
) {
  const { root, home, env } = await piHost()
  const requests: string[] = []
  const model = await createModelProxy({
    audit: { append: async () => {} } as unknown as ModelProxyAudit,
    budget: {
      requiresInputBound: () => false,
      check: () => ({ allowed: true }),
      record: () => 0,
    },
    ...{ socketRoot: root, model: 'unused', provider: 'anthropic', apiKey: 'unused' },
    ttlMs: 60_000,
    routes: async () => ({ apiKey: 'service-fixture', inputLimit: 100_000, effort: false }),
    transport: async (input, init) => {
      const request = new Request(input, init)
      if (request.url.includes('count_tokens')) return Response.json({ input_tokens: 1 })
      requests.push(await request.text())
      const next = turns[requests.length - 1] ?? { text: 'all done' }
      const turn = typeof next === 'function' ? await next() : next
      const reply = snapshot.provider === 'anthropic' ? anthropicTurn : responsesTurn
      return reply(snapshot.model, turn)
    },
  }).open(snapshot)
  onTestFinished(() => model.close())
  const connectors = await createConnectorProxy({
    ...{ socketRoot: root, ttlMs: 60_000, connectors: s.connectors },
  }).open(requester)
  onTestFinished(() => connectors.close())
  model.activate('job-1')
  connectors.activate('job-1')
  const { network } = snapshot
  const denials: unknown[] = []
  const egress =
    network &&
    (await createEgressProxy({
      socketRoot: root,
      denials: { append: async row => void denials.push(row) },
      logger: { warn: () => {}, error: () => {} },
    }).open(network))
  onTestFinished(() => egress?.close())
  egress?.activate('job-1')
  const onHost = <L extends { socket: { hostPath: string; containerPath: string } }>(lease: L) => ({
    ...lease,
    socket: { ...lease.socket, containerPath: lease.socket.hostPath },
  })
  const args = modelCommand(onHost(model), [], snapshot, {
    connectors: onHost(connectors),
    ...(egress && { egress: onHost(egress) }),
  }).slice(1)
  const out = await runPi(args, env, home)
  /** Everything the sandbox could read: its arguments, its files, its output and the model's input. */
  const inside = async () => {
    const files = await readdir(home, { recursive: true, withFileTypes: true })
    const texts = files
      .filter(f => f.isFile())
      .map(f => readFile(join(f.parentPath, f.name), 'utf8'))
    return [args.join(' '), out, ...requests, ...(await Promise.all(texts))].join('\n')
  }
  return { out, requests, inside, denials }
}

const call = (tool: string): Turn => ({ tool, input: { id: 'acme' } })

it.each([
  ['Anthropic', anthropic],
  ['OpenAI', openai],
  ['Anthropic, behind the egress proxy', { ...anthropic, network: { level: 'none' } as const }],
])(
  "pi calls the channel's tools through the job socket on %s",
  async (_, snapshot) => {
    const s = await setup()
    const { out, requests, inside, denials } = await runWith(s, snapshot, [call('crm__get')])
    expect(out).toContain('all done')
    expect(requests).toHaveLength(2)
    expect(requests[0]).toContain('crm__get')
    expect(requests[0]).toContain('crm__create')
    expect(requests[0]).not.toContain('crm__archive')
    expect(requests[1]).toContain('Acme')
    expect(s.server.calls).toEqual(['get'])
    expect(await s.outcomes()).toEqual([['get', 'ok']])
    // The model and the Connectors never go through the egress proxy.
    expect(denials).toEqual([])
    expect((await inside()) + (await s.recorded())).not.toContain(KEY)
  },
  60_000,
)

it('answers a tool revoked mid-run as an error, before any key is read, and pi goes on', async () => {
  const s = await setup()
  const { out, requests } = await runWith(s, anthropic, [
    call('crm__get'),
    async () => {
      await s.bind([])
      s.events.length = 0
      return call('crm__get')
    },
  ])
  expect(out).toContain('all done')
  const result = JSON.parse(requests[2]!).messages.at(-1).content[0]
  expect(result).toMatchObject({ type: 'tool_result', is_error: true })
  expect(JSON.stringify(result)).toContain('tool crm__get is not available')
  expect(s.events).toEqual([])
  expect(await s.outcomes()).toEqual([
    ['get', 'ok'],
    ['get', 'rejected-grant'],
  ])
}, 60_000)

it('adds no tool for a channel without Connectors', async () => {
  const s = await setup()
  await s.bind([])
  const { out, requests } = await runWith(s, anthropic, [])
  expect(out).toContain('all done')
  expect(requests[0]).not.toContain('crm__')
}, 60_000)
