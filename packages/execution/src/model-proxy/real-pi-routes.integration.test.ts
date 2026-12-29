import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ModelProxyAudit } from '@learnn/shared'
import { expect, it, onTestFinished } from 'vitest'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import { anthropicTurn, responsesTurn } from '../test-utils/index.js'
import { piHost, runPi } from './__tests__/real-pi.js'
import { modelCommand } from './command.js'
import { createModelProxy } from './run.js'

// The pinned pi: its real requests through the real socket.
const setup = { environmentId: 'e1', agent: 'pi', setupScript: '', variables: [] } as const
const cases: [string, SandboxSnapshot, string, typeof responsesTurn][] = [
  [
    'openai',
    { ...setup, provider: 'openai', model: 'gpt-x', effort: 'low' },
    'https://api.openai.com/v1/responses',
    responsesTurn,
  ],
  [
    'openrouter, a model without effort',
    { ...setup, provider: 'openrouter', model: 'acme/router-x' },
    'https://openrouter.ai/api/v1/responses',
    responsesTurn,
  ],
  [
    'anthropic, a model newer than pi',
    { ...setup, provider: 'anthropic', model: 'claude-opus-5-6', effort: 'high' },
    'https://api.anthropic.com/v1/messages?beta=true',
    anthropicTurn,
  ],
  [
    'OpenCode Go, overriding the catalogue’s Completions wire with Messages',
    { ...setup, environmentId: 'env-private-fixture', provider: 'opencode-go', model: 'glm-5.3' },
    'https://opencode.ai/inference/go/v1/messages',
    anthropicTurn,
  ],
]

it.each(cases)(
  'pi uses a tool and answers through the proxy on %s',
  async (_name, snapshot, url, turn) => {
    const { root, home, env } = await piHost()

    const apiKey = 'service-fixture-only'
    const go = snapshot.provider === 'opencode-go'
    const requests: Request[] = []
    const transport: typeof fetch = async (input, init) => {
      const request = new Request(input, init)
      if (!go && request.url.includes('count_tokens')) return Response.json({ input_tokens: 10 })
      requests.push(request)
      return requests.length === 1
        ? turn(snapshot.model, {
            tool: 'bash',
            input: { command: 'echo "$GREETING-$(cat made)"' },
          })
        : turn(snapshot.model, { text: 'all done' })
    }
    const outcomes: string[] = []
    const usage: unknown[] = []
    const proxy = createModelProxy({
      audit: { append: async row => void outcomes.push(row.outcome) } as ModelProxyAudit,
      budget: {
        requiresInputBound: () => false,
        check: () => ({ allowed: true }),
        record: used => usage.push(used),
      },
      socketRoot: root,
      model: 'unused',
      provider: 'anthropic',
      apiKey: 'unused',
      ttlMs: 60_000,
      routes: async () => ({ apiKey, inputLimit: 100_000, effort: snapshot.effort !== undefined }),
      transport: go ? async () => new Response(null, { status: 403 }) : transport,
      ...(go && { openCodeGo: { keyFor: async () => apiKey, transport } }),
    })
    const lease = await proxy.open(snapshot)
    onTestFinished(() => lease.close())
    lease.activate('job')
    const local = { ...lease, socket: { ...lease.socket, containerPath: lease.socket.hostPath } }
    const args = modelCommand(local, [], {
      ...snapshot,
      setupScript: 'printf "$GREETING" > made; echo noise',
      variables: [{ name: 'GREETING', value: 'hello' }],
    }).slice(1)
    const out = await runPi(args, env, home)

    expect(out).toContain('all done')
    // The setup script ran first, with the variables, and kept its output off the RPC stream.
    expect(out).not.toContain('noise')
    expect(requests).toHaveLength(2)
    const session = requests[0]!.headers.get('x-opencode-session')
    for (const request of requests) {
      expect(request.url).toBe(url)
      const body = await request.text()
      if (request === requests[1]) expect(body).toContain('hello-hello')
      if (go) {
        expect(JSON.parse(body)).toMatchObject({ model: snapshot.model, stream: true })
        expect(body).not.toContain(lease.token)
        expect(request.headers.has('authorization')).toBe(false)
        expect(request.headers.get('x-api-key')).toBe(apiKey)
        expect(request.headers.get('x-opencode-session')).toBe(session)
        expect(session).toBeTruthy()
        expect(session).not.toBe(lease.token)
        expect(session).not.toContain(snapshot.environmentId)
      } else expect(request.headers.get('authorization')).toBe(`Bearer ${apiKey}`)
    }
    expect(outcomes).toEqual(['forward', 'forward'])
    const { model, provider } = snapshot
    expect(usage).toEqual([
      expect.objectContaining({ model, provider, inputTokens: 10, outputTokens: 5 }),
      expect.objectContaining({ model, provider, inputTokens: 10, outputTokens: 5 }),
    ])
    expect(args.join(' ') + out).not.toContain(apiKey)
    const dirs = (await readdir(home)).filter(name => name.startsWith('pi-agent-'))
    expect(dirs).toHaveLength(1)
    const models = await readFile(join(home, dirs[0]!, 'models.json'), 'utf8')
    expect(models).not.toContain(apiKey)
    if (go)
      expect(JSON.parse(models).providers).toMatchObject({
        'opencode-go': { api: 'anthropic-messages', apiKey: lease.token },
      })
  },
  60_000,
)
