import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { codexHostId } from '@learnn/execution'
import { authorizeSharedCodex, registerSharedCodex } from './shared-codex-login.js'

async function openBrowser(url: URL) {
  const binary = process.platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open'
  const child = spawn(binary, [url.href], { stdio: 'ignore' })
  await once(child, 'spawn')
  child.unref()
}

function readConnection(args: string[]) {
  if (args.length !== 6) throw Error('Private ChatGPT sign-in refused')
  const [destination, team, channel, run, clientId, accountId] = args as [
    string,
    string,
    string,
    string,
    string,
    string,
  ]
  if (
    !/^(?:[a-zA-Z0-9_.-]+@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(destination) ||
    ![team, channel].every(id => /^[A-Za-z0-9_.:-]{1,128}$/.test(id)) ||
    !/^[a-f0-9]{64}$/.test(run) ||
    !/^oaiapp_[a-z0-9_-]+$/i.test(clientId) ||
    !/^[A-Za-z0-9_.:-]{1,256}$/.test(accountId)
  )
    throw Error('Private ChatGPT sign-in refused')
  return {
    destination,
    command: `codex ${team} ${channel} ${run}`,
    returning: { clientId, accountId },
  }
}

async function connect(args: string[], hostId: string, signal: AbortSignal) {
  const connection = readConnection(args)
  const ssh = spawn(
    '/usr/bin/ssh',
    [
      '-T',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ForwardAgent=no',
      '-o',
      'ClearAllForwardings=yes',
      '--',
      connection.destination,
      connection.command,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'], signal },
  )
  ssh.stdin.on('error', () => undefined)
  const accepted = once(ssh, 'close').then(
    ([code]) => code === 0,
    () => false,
  )
  try {
    if (
      !(await authorizeSharedCodex(
        { input: ssh.stdout, output: ssh.stdin, accepted },
        { hostId, openBrowser, fetch, signal, returning: connection.returning },
      ))
    )
      throw Error('Private ChatGPT sign-in refused')
    console.log('Private ChatGPT sign-in accepted')
  } finally {
    ssh.kill()
  }
}

async function main(args: string[], signal: AbortSignal) {
  const [command, hostId, ...fields] = args
  if (!codexHostId(hostId)) throw Error('Private ChatGPT sign-in refused')
  if (command === 'register' && !fields.length) {
    console.log(JSON.stringify(await registerSharedCodex({ hostId, openBrowser, fetch, signal })))
    return
  }
  if (command === 'connect') return connect(fields, hostId, signal)
  throw Error('Private ChatGPT sign-in refused')
}

const abort = new AbortController()
process.once('SIGINT', () => abort.abort())
process.once('SIGTERM', () => abort.abort())
try {
  await main(
    process.argv.slice(2),
    AbortSignal.any([abort.signal, AbortSignal.timeout(5 * 60_000)]),
  )
} catch (error) {
  console.error(
    error instanceof Error && error.message === 'ChatGPT sign-in cleanup unconfirmed'
      ? error.message
      : 'Private ChatGPT sign-in refused',
  )
  process.exitCode = 1
}
