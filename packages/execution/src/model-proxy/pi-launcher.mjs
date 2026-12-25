// Both Docker agents reach the model socket through this loopback relay.
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const [socketPath, capability, model, options, ...args] = process.argv.slice(1)
const {
  command,
  provider,
  basePath,
  config,
  setupScript,
  variables = [],
  connectors,
} = JSON.parse(options)
const env = { ...process.env, ...Object.fromEntries(variables.map(v => [v.name, v.value])) }

/** Setup receives the environment variables. Its output stays off the agent stream. */
async function setUp() {
  if (!setupScript?.trim()) return
  const script = spawn('/bin/sh', ['-c', setupScript], { env, stdio: 'ignore' })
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
async function launchPi(url) {
  const dir = await mkdtemp(join(process.env.HOME, 'pi-agent-'))
  const baseUrl = url + basePath
  await writeFile(
    join(dir, 'models.json'),
    JSON.stringify({ providers: { [provider]: { ...config, baseUrl, apiKey: capability } } }),
    { mode: 0o600 },
  )
  const flags = await connectorFlags(dir)
  await setUp()
  return spawn('pi', ['--provider', provider, '--model', model, ...args, ...flags], {
    env: { ...env, PI_CODING_AGENT_DIR: dir },
    stdio: 'inherit',
  })
}

async function launchClaude(url) {
  await setUp()
  const { HOME, PATH } = process.env
  return spawn(command, [...args, '--model', model], {
    env: {
      HOME,
      PATH,
      CLAUDE_CONFIG_DIR: await mkdtemp(join(HOME, 'claude-')),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ANTHROPIC_BASE_URL: url,
      ANTHROPIC_API_KEY: capability,
    },
    stdio: 'inherit',
  })
}

relay.listen(0, '127.0.0.1')
await once(relay, 'listening')
try {
  const url = 'http://127.0.0.1:' + relay.address().port
  const agent = command === 'claude' ? await launchClaude(url) : await launchPi(url)
  const [code] = await once(agent, 'exit')
  process.exitCode = code ?? 1
} finally {
  relay.close()
  relay.closeAllConnections()
}
