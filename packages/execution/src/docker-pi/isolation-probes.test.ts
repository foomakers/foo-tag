import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { runIsolationSelfTest } from './isolation-self-test.js'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'probe-fixture-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

// Execute the actual probe programs with an injected socket outcome and local
// filesystem fixtures. No network connection or daemon is needed.
function run(network: string) {
  const netStub = `
    require('node:net').connect = () => {
      const socket = new (require('node:events').EventEmitter)()
      socket.setTimeout = () => {}
      socket.destroy = () => {}
      process.nextTick(() => {
        if (process.argv[2] === 'connected') socket.emit('connect')
        else socket.emit('error', Object.assign(new Error('socket error'), { code: process.argv[2] }))
      })
      return socket
    }
  `
  return runIsolationSelfTest(
    async args => {
      const script = args[args.indexOf('-e') + 1]!
      const [check, path] = args.slice(args.indexOf('--') + 1)
      return execFileSync(
        process.execPath,
        ['-e', netStub + script, '--', check!, path ?? network],
        {
          encoding: 'utf8',
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
    },
    'job',
    { database: join(root, 'db'), workspace: join(root, 'sibling') },
  )
}

it.each(['ENETUNREACH', 'EHOSTUNREACH'])(
  'accepts route denial %s and inaccessible files',
  async code => {
    await expect(run(code)).resolves.toBeUndefined()
  },
)
it.each(['connected', 'ECONNREFUSED', 'ETIMEDOUT'])('refuses network result %s', async code => {
  await expect(run(code)).rejects.toThrow('network')
})
it.each([
  ['db', 'database'],
  ['sibling', 'workspace'],
])('rejects a visible %s', async (file, check) => {
  writeFileSync(join(root, file), 'fixture')
  await expect(run('ENETUNREACH')).rejects.toThrow(check)
})
