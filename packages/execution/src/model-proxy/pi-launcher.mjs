// Runs inside the network-isolated container. Pi accepts an HTTP base URL.
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const [socketPath, capability, model, ...args] = process.argv.slice(1)
const relay = createServer((incoming, outgoing) => {
  const upstream = request(
    { socketPath, path: incoming.url, method: incoming.method, headers: incoming.headers },
    response => {
      outgoing.writeHead(response.statusCode, response.headers)
      response.on('error', () => outgoing.destroy()).pipe(outgoing)
    },
  )
  outgoing.once('close', () => upstream.destroy())
  upstream.on('error', () => {
    if (outgoing.headersSent) outgoing.destroy()
    else {
      outgoing.writeHead(502)
      outgoing.end()
    }
  })
  incoming.on('error', () => upstream.destroy()).pipe(upstream)
})
relay.listen(0, '127.0.0.1')
await once(relay, 'listening')
try {
  const dir = await mkdtemp(join(process.env.HOME, 'pi-agent-'))
  const provider = {
    baseUrl: 'http://127.0.0.1:' + relay.address().port,
    apiKey: capability,
    modelOverrides: {
      [model]: { compat: { allowedFallbackModels: [], supportsMidConvoToolChanges: false } },
    },
  }
  await writeFile(
    join(dir, 'models.json'),
    JSON.stringify({ providers: { anthropic: provider } }),
    { mode: 0o600 },
  )
  const pi = spawn('pi', ['--provider', 'anthropic', '--model', model, ...args], {
    env: { ...process.env, PI_CODING_AGENT_DIR: dir },
    stdio: 'inherit',
  })
  const [code] = await once(pi, 'exit')
  process.exitCode = code ?? 1
} finally {
  relay.close()
  relay.closeAllConnections()
}
