import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { NetworkRules } from '@learnn/shared'
import { describe, expect, it, onTestFinished } from 'vitest'
import { modelCommand } from './command.js'
import { createEgressProxy } from '../egress-proxy/socket.js'
import { destination } from '../egress-proxy/__tests__/client.js'
import { listenModelSocket } from './server.js'

const CALLS = 400

/** Stands in for pi: sends its calls through the relay and prints each status. */
const pi = `#!${process.execPath}
const { providers } = JSON.parse(require('fs').readFileSync(process.env.PI_CODING_AGENT_DIR + '/models.json'))
const body = JSON.stringify({ input: 'x'.repeat(6000) })
const call = async () => {
  const response = await fetch(providers.anthropic.baseUrl + '/v1', { method: 'POST', body })
  await response.text()
  return response.status
}
;(async () => {
  const statuses = []
  while (statuses.length < ${CALLS}) statuses.push(...(await Promise.all(Array.from({ length: 8 }, call))))
  console.log(JSON.stringify(statuses))
})()
`

// On Linux a write to a socket the service has closed is an EPIPE, even an empty one.
it('delivers every answer of a service that closes as soon as it has the whole request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pl-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'pi'), pi, { mode: 0o755 })
  let served = 0
  const socket = join(root, 's')
  const stop = await listenModelSocket(socket, async () => {
    served++
    return new Response('ok')
  })
  onTestFinished(stop)

  const [, ...args] = modelCommand(
    { model: 'm', token: 't', socket: { hostPath: socket, containerPath: socket } },
    [],
  )
  const env = { HOME: root, PATH: `${root}:${process.env['PATH']}` }
  const { stdout } = await promisify(execFile)(process.execPath, args, { env })

  const statuses = JSON.parse(stdout) as number[]
  expect(statuses.filter(status => status !== 200)).toEqual([])
  expect(served).toBe(statuses.length)
}, 30_000)

/** `node connect.cjs <host>`: exits with 0 when the proxy of the environment lets it through. */
const connector = `
const proxy = new URL(process.env.HTTPS_PROXY)
const socket = require('net').connect(proxy.port, proxy.hostname)
const host = process.argv[2]
socket.write('CONNECT ' + host + ':443 HTTP/1.1\\r\\nHost: ' + host + '\\r\\n\\r\\n')
socket.once('data', data => process.exit(String(data).includes(' 200 ') ? 0 : 1))
socket.once('close', () => process.exit(1))
`
const PROXY_NAMES = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']

/** Stands in for pi: prints its proxy variables and whether the model still answers. */
const probingPi = `#!${process.execPath}
const { providers } = JSON.parse(require('fs').readFileSync(process.env.PI_CODING_AGENT_DIR + '/models.json'))
fetch(providers.anthropic.baseUrl + '/v1', { method: 'POST', body: '{}' }).then(response => {
  const env = Object.entries(process.env).filter(([name]) => /proxy/i.test(name))
  const offline = process.argv.includes('--offline')
  console.log(JSON.stringify({ model: response.status, env: Object.fromEntries(env), offline }))
})
`

describe('egress of a job', () => {
  async function launch(
    network: NetworkRules | undefined,
    setupScript = '',
    variables: { name: string; value: string }[] = [],
  ) {
    const root = await mkdtemp(join(tmpdir(), 'pl-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    await writeFile(join(root, 'pi'), probingPi, { mode: 0o755 })
    await writeFile(join(root, 'connect.cjs'), connector)
    const model = join(root, 'm')
    onTestFinished(await listenModelSocket(model, async () => new Response('ok')))
    const { dial, dialled } = await destination()
    const hosts: string[] = []
    const lease =
      network &&
      (await createEgressProxy({
        socketRoot: root,
        denials: { append: async row => void hosts.push(row.host) },
        logger: { warn: () => {}, error: () => {} },
        resolve: async () => ['140.82.121.4'],
        dial,
      }).open(network))
    onTestFinished(() => lease?.close())
    lease?.activate('job-1')
    const [, ...args] = modelCommand(
      { model: 'm', token: 't', socket: { hostPath: model, containerPath: model } },
      [],
      { setupScript, variables },
      lease && {
        egress: { socket: { ...lease.socket, containerPath: lease.socket.hostPath } },
      },
    )
    const env = { HOME: root, PATH: `${root}:${process.env['PATH']}` }
    const run = promisify(execFile)(process.execPath, args, { env })
    return { run, dialled, denied: hosts }
  }
  const allowlist: NetworkRules = { level: 'allowlist', domains: ['github.com'] }

  it('disables pi startup requests to pi.dev when network rules apply', async () => {
    const { run } = await launch({ level: 'none' })
    expect(JSON.parse((await run).stdout).offline).toBe(true)
  })

  it('gives the script and pi a loopback proxy that reaches the socket', async () => {
    const variables = [{ name: 'HTTPS_PROXY', value: 'http://elsewhere:1' }]
    const script = 'node "$HOME/connect.cjs" github.com'
    const { run, dialled, denied } = await launch(allowlist, script, variables)
    const { model, env } = JSON.parse((await run).stdout)
    expect(dialled).toEqual([['140.82.121.4', 443]])
    expect(denied).toEqual([])
    const urls = PROXY_NAMES.map(name => env[name])
    expect(urls[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(new Set(urls).size).toBe(1)
    // The model relay is on loopback too, and stays direct.
    expect(model).toBe(200)
    for (const name of ['NO_PROXY', 'no_proxy'])
      expect(env[name].split(',')).toEqual(expect.arrayContaining(['127.0.0.1', 'localhost']))
    expect(env.NODE_USE_ENV_PROXY).toBe('1')
  })

  it('does not start pi when the script needs a blocked host', async () => {
    const { run, dialled, denied } = await launch(allowlist, 'node "$HOME/connect.cjs" evil.com')
    await expect(run).rejects.toMatchObject({ code: 1, stdout: '' })
    expect(dialled).toEqual([])
    expect(denied).toEqual(['evil.com'])
  })

  it('without rules keeps the last command status and sets no proxy', async () => {
    const { run } = await launch(undefined, 'false\nexit 22 | true')
    expect(JSON.parse((await run).stdout)).toEqual({ model: 200, env: {}, offline: false })
  })
})
