import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { describe, it, expect, onTestFinished } from 'vitest'
import { ProxyAuditStore } from '@learnn/storage-sqlite'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import { createModelProxy } from '../model-proxy/run.js'
import { anthropicTurn, responsesTurn } from '../test-utils/index.js'
import { modelCommand } from '../model-proxy/command.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { NodeDockerRuntime } from './node-docker-runtime.js'
import { PiRpcAdapter } from './pi-rpc-adapter.js'
import { DockerPiSandboxProvider } from './provider.js'

// PI_REAL_CONTRACT=1 PI_IMAGE=<image with pi@1.4.0> PI_WORKSPACE=<dir> pnpm test
// PI_SOCKET_ROOT must be on a filesystem Docker can bind-mount as a Unix socket.
// Rerun on every pi version bump (RPC drift mitigation).
const enabled = process.env['PI_REAL_CONTRACT'] === '1'
const model = 'claude-sonnet-4-6'
const marker = randomUUID()

function inspectSandbox(id: string, plant = false) {
  const probe = readFileSync(new URL('./__tests__/inspect-sandbox.mjs', import.meta.url), 'utf8')
  const control = marker + '-planted'
  const args = [
    'exec',
    '-i',
    ...(plant ? ['--env', 'CONTROL=' + control] : []),
    id,
    'node',
    '--input-type=module',
    '-e',
    probe,
    '--',
    ...(plant ? [control] : []),
  ]
  // The inspector receives only the random prefix of the synthetic key.
  return JSON.parse(
    execFileSync('docker', args, { input: marker, encoding: 'utf8', timeout: 30000 }),
  )
}

const base = { environmentId: 'e1', agent: 'pi', setupScript: '', variables: [] } as const
const routes: [string, SandboxSnapshot | undefined, string, typeof responsesTurn][] = [
  ['no environment', undefined, 'https://api.anthropic.com/v1/messages?beta=true', anthropicTurn],
  [
    'Anthropic',
    { ...base, provider: 'anthropic', model, effort: 'low' },
    'https://api.anthropic.com/v1/messages?beta=true',
    anthropicTurn,
  ],
  [
    'OpenAI',
    { ...base, provider: 'openai', model: 'gpt-x', effort: 'low' },
    'https://api.openai.com/v1/responses',
    responsesTurn,
  ],
  [
    'OpenRouter',
    { ...base, provider: 'openrouter', model: 'acme/router-x' },
    'https://openrouter.ai/api/v1/responses',
    responsesTurn,
  ],
]

describe.skipIf(!enabled)('real pi --mode rpc over a real container', () => {
  it.each(routes)(
    'settles one turn through the service socket under the isolation profile: %s',
    async (_name, snapshot, url, turn) => {
      const root = await mkdtemp(join(process.env['PI_SOCKET_ROOT'] ?? tmpdir(), 'pi-'))
      onTestFinished(() => rm(root, { recursive: true, force: true }))
      const db = new Database(join(root, 'service.sqlite'))
      onTestFinished(() => {
        db.close()
      })
      const lifecycle = new DockerLifecycle(new NodeDockerRuntime(undefined, db.name))
      const credentialPath = join(root, 'credential.sock')
      const credential = createServer(socket => socket.destroy())
      await once(credential.listen(credentialPath), 'listening')
      onTestFinished(() => new Promise<void>(done => credential.close(() => done())))
      const apiKey = marker + '-' + randomUUID()
      const requests: { url: string; authorized: boolean }[] = []
      const proxy = createModelProxy({
        audit: new ProxyAuditStore(db),
        routes: async () => ({ apiKey, inputLimit: 100_000, effort: !!snapshot?.effort }),
        socketRoot: root,
        apiKey,
        model,
        provider: 'anthropic',
        ttlMs: 120000,
        budget: {
          requiresInputBound: () => false,
          check: () => ({ allowed: true }),
          record: () => 0,
        },
        transport: async (url, init) => {
          if (new URL(String(url)).pathname === '/v1/messages/count_tokens')
            return Response.json({ input_tokens: 1 })
          requests.push({
            url: String(url),
            authorized: new Headers(init?.headers).get('authorization') === 'Bearer ' + apiKey,
          })
          return turn(snapshot?.model ?? model, { text: 'socket reply' })
        },
      })
      const lease = await proxy.open(snapshot)
      let id: string | undefined
      try {
        const started = await lifecycle.start(
          {
            image: process.env['PI_IMAGE'] ?? '',
            workspaceDir: process.env['PI_WORKSPACE'] ?? '',
            sockets: [
              { hostPath: credentialPath, containerPath: '/run/credential-proxy.sock' },
              lease.socket,
            ],
            command: modelCommand(lease, [], snapshot),
          },
          container => lease.activate(container),
        )
        id = started.id
        const adapter = new PiRpcAdapter(started.stdio)
        adapter.prompt('Reply once.')
        const kinds: string[] = []
        const output: string[] = []
        let settled: { aborted: boolean } | undefined
        for await (const o of adapter.events()) {
          kinds.push(o.type)
          if (o.type === 'output') output.push(o.text)
          if (o.type === 'settled') settled = o
        }
        expect(kinds).toContain('output')
        expect(kinds.at(-1)).toBe('settled')
        expect(settled?.aborted).toBe(false)
        expect(output.join('')).toBe('socket reply')
        expect(requests).toEqual([{ url, authorized: true }])
        expect(db.prepare('SELECT job,outcome FROM model_proxy_audit').all()).toEqual([
          { job: id, outcome: 'forward' },
        ])
        expect(inspectSandbox(id)).toEqual({
          pi: true,
          leaks: [],
          sockets: ['/run/credential-proxy.sock', lease.socket.containerPath],
          interfaces: ['lo'],
        })
        expect(inspectSandbox(id, true).leaks).toEqual(['argv', 'env', 'file'])
      } finally {
        if (id) await lifecycle.stop(id)
        await lease.close()
      }
    },
    120_000,
  )
})

it.skipIf(!enabled)(
  'a kept sandbox gives its files to the next runs, without running its setup again',
  async () => {
    const root = await mkdtemp(join(process.env['PI_SOCKET_ROOT'] ?? tmpdir(), 'pi-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const db = new Database(join(root, 'service.sqlite'))
    onTestFinished(() => void db.close())
    const credentialPath = join(root, 'credential.sock')
    const credential = createServer(socket => socket.destroy())
    await once(credential.listen(credentialPath), 'listening')
    onTestFinished(() => new Promise<void>(done => credential.close(() => done())))
    const provider = new DockerPiSandboxProvider({
      lifecycle: new DockerLifecycle(new NodeDockerRuntime(undefined, db.name)),
      resolveMount: async () => ({ commit: 'c0ffee', skills: [] }),
      prepareWorkspace: async () => {
        const dir = await mkdtemp(join(root, 'work-'))
        await chmod(dir, 0o777)
        return dir
      },
      image: process.env['PI_IMAGE'] ?? '',
      modelProxy: createModelProxy({
        ...{ audit: new ProxyAuditStore(db), socketRoot: root, ttlMs: 120_000 },
        ...{ apiKey: marker, model, provider: 'anthropic' },
        routes: async () => ({ apiKey: marker, inputLimit: 100_000, effort: false }),
        budget: {
          ...{ requiresInputBound: () => false, record: () => 0 },
          check: () => ({ allowed: true }),
        },
        transport: async url =>
          new URL(String(url)).pathname === '/v1/messages/count_tokens'
            ? Response.json({ input_tokens: 1 })
            : anthropicTurn(model, { text: 'socket reply' }),
      }),
      sockets: [{ hostPath: credentialPath, containerPath: '/run/credential-proxy.sock' }],
    })
    onTestFinished(() => provider.stopKept())
    // This script fails when it runs twice.
    const setupScript = 'mkdir /workspace/once'
    const snapshot = { ...base, provider: 'anthropic', model, setupScript } as const
    const run = async (sandboxId?: string) => {
      const { jobId, restored } = await provider.startJob({
        ...{ channelId: 'C1', repo: 'o/r', prompt: 'Reply once.' },
        snapshot,
        keep: { key: 't', minutes: 5, ...(sandboxId && { resume: { sandboxId } }) },
      })
      for await (const _ of provider.events(jobId)) void _
      return { jobId, restored, result: await provider.result(jobId) }
    }
    const inside = (id: string, script: string) =>
      execFileSync('docker', ['exec', id, 'sh', '-c', script], { encoding: 'utf8' }).trim()

    const first = await run()
    expect(first.result).toMatchObject({ status: 'completed', output: 'socket reply', kept: {} })
    // Only the container's first process is left, besides this probe.
    expect(inside(first.jobId, 'cat /proc/[0-9]*/comm')).not.toContain('pi')
    inside(first.jobId, 'echo uncommitted > /workspace/edit')
    const second = await run(first.jobId)
    expect(second.restored).toEqual({ state: 'same-sandbox' })
    expect(second.result).toMatchObject({ status: 'completed', output: 'socket reply' })
    expect(inside(first.jobId, 'cat /workspace/edit')).toBe('uncommitted')
  },
  120_000,
)
