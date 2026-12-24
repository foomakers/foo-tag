import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { describe, it, expect, onTestFinished } from 'vitest'
import { createModelProxy } from '../model-proxy/run.js'
import { modelCommand } from '../model-proxy/command.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { NodeDockerRuntime } from './node-docker-runtime.js'
import { PiRpcAdapter } from './pi-rpc-adapter.js'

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

function anthropicStream() {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'socket reply' } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 2 },
    },
    { type: 'message_stop' },
  ]
  return new Response(
    events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

describe.skipIf(!enabled)('real pi --mode rpc over a real container', () => {
  it('settles one turn through the service socket under the isolation profile', async () => {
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
      db,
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
        return anthropicStream()
      },
    })
    const lease = await proxy.open()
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
          command: modelCommand(lease, []),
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
      expect(requests).toEqual([
        { url: 'https://api.anthropic.com/v1/messages?beta=true', authorized: true },
      ])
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
  }, 120_000)
})
