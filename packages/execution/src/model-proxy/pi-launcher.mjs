// Runs inside the network-isolated container. Pi accepts an HTTP base URL.
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const [socketPath, capability, model, options, ...args] = process.argv.slice(1)
const { provider, basePath, config, setupScript, variables = [], connectors } = JSON.parse(options)
const env = { ...process.env, ...Object.fromEntries(variables.map(v => [v.name, v.value])) }

/** The environment's script, before pi. Its output stays off the RPC stream. */
async function setUp() {
  if (!setupScript?.trim()) return
  const script = spawn('sh', ['-c', setupScript], { env, stdio: ['ignore', 2, 2] })
  const [code] = await once(script, 'exit')
  if (code !== 0) throw new Error('setup script failed')
}

/** The Connector extension and its socket credentials, private to this job; returns pi's flags. */
async function connectorFlags(dir) {
  if (!connectors) return []
  const { extension, ...job } = connectors
  const file = join(dir, 'connectors.js')
  await writeFile(join(dir, 'connectors.json'), JSON.stringify(job), { mode: 0o600 })
  await writeFile(file, extension, { mode: 0o600 })
  return ['--extension', file]
}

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
  // One write: the service may answer and close as soon as it has the body, so a later one fails.
  const body = []
  incoming
    .on('error', () => upstream.destroy())
    .on('data', chunk => body.push(chunk))
    .on('end', () => upstream.end(Buffer.concat(body)))
})
relay.listen(0, '127.0.0.1')
await once(relay, 'listening')
try {
  const dir = await mkdtemp(join(process.env.HOME, 'pi-agent-'))
  const baseUrl = 'http://127.0.0.1:' + relay.address().port + basePath
  await writeFile(
    join(dir, 'models.json'),
    JSON.stringify({ providers: { [provider]: { ...config, baseUrl, apiKey: capability } } }),
    { mode: 0o600 },
  )
  const flags = await connectorFlags(dir)
  await setUp()
  const pi = spawn('pi', ['--provider', provider, '--model', model, ...args, ...flags], {
    env: { ...env, PI_CODING_AGENT_DIR: dir },
    stdio: 'inherit',
  })
  const [code] = await once(pi, 'exit')
  process.exitCode = code ?? 1
} finally {
  relay.close()
  relay.closeAllConnections()
}
