// Runs as the sandbox user via docker exec while pi is still serving RPC.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'

const marker = readFileSync(0, 'utf8')
const leaks = new Set()
const sockets = []
let pi = false

// The control process also carries the planted marker in argv and its environment.
if (process.argv[1]) writeFileSync('/tmp/.control', process.argv[1], { flag: 'wx' })
for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
  const argv = readFileSync('/proc/' + pid + '/cmdline')
  const env = readFileSync('/proc/' + pid + '/environ')
  // pi sets its process title, replacing the original RPC flags in cmdline.
  if (argv.includes('pi\0') && env.includes('PI_CODING_AGENT_DIR=')) pi = true
  if (argv.includes(marker)) leaks.add('argv')
  if (env.includes(marker)) leaks.add('env')
}

function scan(directory) {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name)
    if (path === '/proc' || path === '/sys') continue
    try {
      // lstat sees the bound socket even when readdir reports a regular file.
      const entry = lstatSync(path)
      if (entry.isDirectory()) scan(path)
      if (entry.isSocket()) sockets.push(path)
      if (entry.isFile() && readFileSync(path).includes(marker)) leaks.add('file')
    } catch (error) {
      // The unprivileged executor cannot read root-only image files.
      if (error.code !== 'EACCES') throw error
    }
  }
}
scan('/')

// TEST-NET-1. A timeout or refusal would still imply a route off loopback.
const direct = connect(443, '192.0.2.1')
await assert.rejects(once(direct, 'connect'), { code: 'ENETUNREACH' })
console.log(
  JSON.stringify({
    pi,
    leaks: [...leaks].sort(),
    sockets: sockets.sort(),
    interfaces: Object.keys(networkInterfaces()),
  }),
)
