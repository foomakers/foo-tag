import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { anthropicTurn } from '../test-utils/index.js'
import { piHost, runPi } from './__tests__/real-pi.js'
import { anthropicApi } from './anthropic-api.js'
import { trackUsage } from './anthropic-forwarder.js'
import { listenModelSocket, type ModelRequest } from './server.js'

// Offline wire probe. Only the pinned client and local relay are real.
// Live OpenCode Go verification is deferred.
it('accepts pi Messages for an OpenCode Go fixture and reads scripted usage', async () => {
  const { root, env, home } = await piHost()
  const socket = join(root, 's')
  const model = 'minimax-m3'
  const api = anthropicApi({ model })
  const calls: ModelRequest[] = []
  const usage: unknown[] = []
  const stop = await listenModelSocket(socket, async request => {
    calls.push(request)
    return trackUsage(anthropicTurn(model, { text: 'fixture reply' }), counts => usage.push(counts))
  })
  onTestFinished(stop)
  const launcher = await readFile(new URL('./pi-launcher.mjs', import.meta.url), 'utf8')
  const options = {
    provider: 'opencode-go',
    basePath: '',
    config: { api: 'anthropic-messages', models: [{ id: model }] },
  }
  const out = await runPi(
    [
      '--input-type=module',
      '-e',
      launcher,
      '--',
      socket,
      'local-capability',
      model,
      JSON.stringify(options),
      '--mode',
      'rpc',
      '--no-session',
      '--no-skills',
    ],
    env,
    home,
  )
  expect(calls).toHaveLength(1)
  const request = calls[0]!
  expect(request).toMatchObject({
    method: 'POST',
    token: 'local-capability',
    body: { model, stream: true },
  })
  expect(api.paths).toContain(request.path)
  expect(api.validate(request)).toMatchObject({ body: request.body })
  expect(out).toContain('fixture reply')
  expect(usage).toEqual([{ inputTokens: 10, outputTokens: 5 }])
}, 60_000)
