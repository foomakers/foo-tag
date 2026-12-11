import type { DockerExec } from './node-docker-runtime.js'

export interface ProbeTargets {
  readonly database: string
  readonly workspace: string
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

export async function runIsolationSelfTest(
  exec: DockerExec,
  id: string,
  targets: ProbeTargets,
): Promise<void> {
  const probes = [
    ['network', networkProbe],
    ['database', pathProbe, targets.database],
    ['workspace', pathProbe, targets.workspace],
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
