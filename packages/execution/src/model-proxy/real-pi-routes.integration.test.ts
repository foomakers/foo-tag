import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ModelProxyAudit } from '@learnn/shared'
import { expect, it, onTestFinished } from 'vitest'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import { anthropicTurn, responsesTurn } from '../test-utils/index.js'
import { modelCommand } from './command.js'
import { createModelProxy } from './run.js'

// The pinned pi (root devDependency), outside Docker: its real requests through the real socket.
const cli = fileURLToPath(
  new URL(
    '../../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
    import.meta.url,
  ),
)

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
]

/** Runs pi until its turn settles; the records of its stdout. */
function runPi(args: string[], env: Record<string, string>, cwd: string) {
  return new Promise<string>((resolve, reject) => {
    let out = ''
    const child = execFile(process.execPath, args, { env, cwd, timeout: 40_000 }, error =>
      out.includes('"agent_settled"') ? resolve(out) : reject(error ?? new Error(out)),
    )
    child.stdout?.on('data', chunk => {
      out += chunk
      if (out.includes('"agent_settled"')) child.stdin?.end()
    })
    child.stdin?.write(JSON.stringify({ type: 'prompt', message: 'Go.' }) + '\n')
  })
}

it.each(cases)(
  'pi uses a tool and answers through the proxy on %s',
  async (_name, snapshot, url, turn) => {
    const root = await mkdtemp(join(tmpdir(), 'rp-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const [home, bin] = [join(root, 'home'), join(root, 'bin')]
    await Promise.all([mkdir(home), mkdir(bin)])
    await writeFile(join(bin, 'pi'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`)
    await chmod(join(bin, 'pi'), 0o755)

    const apiKey = 'service-fixture-only'
    const requests: { url: string; auth: string | null; body: string }[] = []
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
      transport: async (input, init) => {
        const request = new Request(input, init)
        if (request.url.includes('count_tokens')) return Response.json({ input_tokens: 10 })
        const auth = request.headers.get('authorization')
        requests.push({ url: request.url, auth, body: await request.text() })
        return requests.length === 1
          ? turn(snapshot.model, {
              tool: 'bash',
              input: { command: 'echo "$GREETING-$(cat made)"' },
            })
          : turn(snapshot.model, { text: 'all done' })
      },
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
    const env = { HOME: home, PATH: `${bin}:${process.env['PATH']}`, PI_OFFLINE: '1' }
    const out = await runPi(args, env, home)

    expect(out).toContain('all done')
    // The setup script ran first, with the variables, and kept its output off the RPC stream.
    expect(out).not.toContain('noise')
    expect(requests).toHaveLength(2)
    expect(requests[1]?.body).toContain('hello-hello')
    for (const request of requests) expect(request).toMatchObject({ url, auth: `Bearer ${apiKey}` })
    expect(outcomes).toEqual(['forward', 'forward'])
    const { model, provider } = snapshot
    expect(usage).toEqual([
      expect.objectContaining({ model, provider, inputTokens: 10, outputTokens: 5 }),
      expect.objectContaining({ model, provider, inputTokens: 10, outputTokens: 5 }),
    ])
    expect(args.join(' ') + out).not.toContain(apiKey)
    for (const dir of (await readdir(home)).filter(name => name.startsWith('pi-agent-')))
      expect(await readFile(join(home, dir, 'models.json'), 'utf8')).not.toContain(apiKey)
  },
  60_000,
)
