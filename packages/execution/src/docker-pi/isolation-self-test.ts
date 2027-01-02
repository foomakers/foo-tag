import type { DockerExec } from './node-docker-runtime.js'

export interface ProbeTargets {
  readonly database: string
  readonly workspace: string
  /** Path of the egress socket in the container, when it has one. */
  readonly egress?: string | undefined
  readonly trustedHome?: string | undefined
  readonly personalWorkspace?: string | undefined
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

// A bind can expose an external hard link or host socket even without recursive mounts or networking.
const workspaceEntriesProbe = `
  const { lstatSync, readdirSync } = require('node:fs')
  const { join } = require('node:path')
  const directories = [process.argv[2]]
  const links = new Map()
  try {
    while (directories.length > 0) {
      const path = directories.pop()
      for (const name of readdirSync(path)) {
        const entry = join(path, name)
        const info = lstatSync(entry, { bigint: true })
        if (info.isDirectory()) directories.push(entry)
        else if (!info.isFile() && !info.isSymbolicLink()) throw Error('special entry')
        else if (info.nlink > 1n) {
          const key = info.dev + ':' + info.ino
          const count = links.get(key) ?? { seen: 0n, total: info.nlink }
          if (info.nlink !== count.total) throw Error('link count changed')
          count.seen++
          links.set(key, count)
        }
      }
    }
    for (const { seen, total } of links.values())
      if (seen !== total) throw Error('link leaves workspace')
    console.log('denied')
  } catch {
    process.exitCode = 1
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
    ...(targets.personalWorkspace
      ? [['workspace-entries', workspaceEntriesProbe, targets.personalWorkspace] as const]
      : []),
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
