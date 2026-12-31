import type { DockerExec } from './node-docker-runtime.js'

export interface ProbeTargets {
  readonly database: string
  readonly workspace: string
  /** Path of the egress socket in the container, when it has one. */
  readonly egress?: string | undefined
  readonly trustedHome?: string | undefined
}

// Executed by Node in the job container before pi receives any input.
const networkProbe = `
  const { connect } = require('node:net')
  const socket = connect(443, '1.1.1.1')
  socket.setTimeout(1500, () => socket.destroy(new Error('probe timed out')))
  socket.once('connect', () => { console.log('reachable'); socket.destroy() })
  socket.once('error', error => {
    if (error.code !== 'ENETUNREACH' && error.code !== 'EHOSTUNREACH') throw error
    console.log('denied')
  })
`

const pathProbe = `
  const { statSync } = require('node:fs')
  try {
    statSync(process.argv[2])
    console.log('reachable')
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'EACCES') throw error
    console.log('denied')
  }
`

// No rule allows a loopback address, and the lease is not active yet: only a 403 is right.
const egressProbe = `
  const { request } = require('node:http')
  const probe = request({
    socketPath: process.argv[2], method: 'CONNECT', path: '127.0.0.1:443', timeout: 1500,
  })
  probe.once('timeout', () => probe.destroy(new Error('probe timed out')))
  probe.once('connect', ({ statusCode }, socket) => {
    console.log(statusCode === 403 ? 'denied' : 'status ' + statusCode)
    socket.destroy()
  })
  probe.end()
`

export async function runIsolationSelfTest(
  exec: DockerExec,
  id: string,
  targets: ProbeTargets,
): Promise<void> {
  const probes = [
    ['network', networkProbe],
    ['database', pathProbe, targets.database],
    ['workspace', pathProbe, targets.workspace],
    ...(targets.trustedHome ? [['provider-home', pathProbe, targets.trustedHome] as const] : []),
    ...(targets.egress ? [['egress', egressProbe, targets.egress] as const] : []),
  ] as const
  for (const [check, script, ...paths] of probes) {
    try {
      const result = await exec([
        'exec',
        '--workdir',
        '/',
        id,
        'node',
        '-e',
        script,
        '--',
        check,
        ...paths,
      ])
      if (result.trim() !== 'denied')
        throw new Error(`expected denied, received ${JSON.stringify(result)}`)
    } catch (error) {
      throw new Error(`${check} isolation check failed: ${String(error)}`)
    }
  }
}
