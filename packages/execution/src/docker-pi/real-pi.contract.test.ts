import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import { describe, it, expect, vi } from 'vitest'
import { createModelProxy } from '../model-proxy/run.js'
import { modelCommand } from '../model-proxy/command.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { NodeDockerRuntime } from './node-docker-runtime.js'
import { PiRpcAdapter } from './pi-rpc-adapter.js'

// PI_REAL_CONTRACT=1 PI_IMAGE=<image with pi@1.4.0> PI_WORKSPACE=<dir> pnpm test
// PI_SOCKET_ROOT must be on a filesystem Docker can bind-mount as a Unix socket.
const enabled = process.env['PI_REAL_CONTRACT'] === '1'
const model = 'claude-sonnet-4-6'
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
    const lifecycle = new DockerLifecycle(new NodeDockerRuntime())
    const db = new Database(':memory:')
    const transport = vi.fn(anthropicStream)
    const proxy = createModelProxy({
      db,
      socketRoot: process.env['PI_SOCKET_ROOT'] ?? tmpdir(),
      apiKey: 'contract-fixture',
      model,
      ttlMs: 120000,
      transport,
    })
    const lease = await proxy.open()
    let id: string | undefined
    try {
      const started = await lifecycle.start(
        {
          image: process.env['PI_IMAGE'] ?? '',
          workspaceDir: process.env['PI_WORKSPACE'] ?? '',
          sockets: [{ hostPath: lease.socket.hostPath, containerPath: lease.socket.containerPath }],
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
      expect(transport).toHaveBeenCalledTimes(1)
      expect(db.prepare('SELECT job,outcome FROM model_proxy_audit').all()).toEqual([
        { job: id, outcome: 'forward' },
      ])
    } finally {
      if (id) await lifecycle.stop(id)
      await lease.close()
      db.close()
    }
  }, 120_000)
})
