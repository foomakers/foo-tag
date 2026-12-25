import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it, onTestFinished } from 'vitest'
import { modelCommand } from './command.js'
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
