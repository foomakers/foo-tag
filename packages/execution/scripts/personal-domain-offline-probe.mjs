// Staged alongside compiled native-domain-supervisor.js and private-child.js by the host probe script.
// Synthetic only: no provider binaries, external networking, real login or credentials.
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, realpath, access, lstat } from 'node:fs/promises'
import { NativeDomainSupervisor } from './native-domain-supervisor.js'
import { spawnPrivateNativeProcess } from './private-child.js'

const owner = Object.freeze({
  teamId: 'synthetic-team',
  userId: 'synthetic-a',
  channelId: 'synthetic-channel',
  accountId: 'synthetic-account',
  provider: 'codex',
  runId: 'run1',
})
const signal = new AbortController().signal
const root = '/tmp/private',
  workspace = '/tmp/separate-workspace'
await mkdir(root, { mode: 0o700 })
await mkdir(workspace, { mode: 0o700 })
const tracked = new Set()
const verify = async () => {
  const status = await readFile('/proc/self/status', 'utf8')
  const net = await readdir('/sys/class/net')
  const socketAbsent = await access('/var/run/docker.sock').then(
    () => false,
    () => true,
  )
  return (
    process.getuid() === 10001 &&
    /CapEff:\s*0{16}/.test(status) &&
    /NoNewPrivs:\s*1/.test(status) &&
    net.length === 1 &&
    net[0] === 'lo' &&
    socketAbsent
  )
}
assert.equal(await verify(), true)
const boundary = {
  verify,
  launch: async (_owner, options) => {
    assert.equal(await verify(), true)
    const child = await spawnPrivateNativeProcess(options)
    tracked.add(child)
    return child
  },
  stop: async () => {
    await Promise.all([...tracked].map(child => child.terminate()))
    tracked.clear()
    return true
  },
}
const supervisor = new NativeDomainSupervisor(root, boundary)
const lease = await supervisor.acquire(owner, workspace, signal)
assert.ok(lease)
const child = await lease.launch({
  binary: await realpath(process.execPath),
  home: lease.home,
  provider: 'codex',
  args: [
    '-e',
    String.raw`const fs=require('node:fs');const s=fs.readFileSync('/proc/self/status','utf8');console.log(JSON.stringify({uid:process.getuid(),network:fs.readdirSync('/sys/class/net'),nonewpriv:/NoNewPrivs:\s*1/.test(s),ambient:!!process.env.AMBIENT_SECRET,plan:process.env.ACCESS_TOKEN==='synthetic-only',home:process.cwd()===process.env.HOME,docker:fs.existsSync('/var/run/docker.sock')}))`,
  ],
  codexToken: 'synthetic-only',
  signal,
})
child.close()
let output = ''
for await (const line of child.lines) output += line
assert.equal(await child.wait(), 0)
const facts = JSON.parse(output)
assert.deepEqual(facts, {
  uid: 10001,
  network: ['lo'],
  nonewpriv: true,
  ambient: false,
  plan: true,
  home: true,
  docker: false,
})
await lease.dispose()
await assert.rejects(lstat(lease.home), { code: 'ENOENT' })
const restarted = new NativeDomainSupervisor(root, boundary)
assert.equal(await restarted.acquire({ ...owner, runId: 'r2' }, workspace, signal), undefined)
await lease.confirmCleanup()
const next = await restarted.acquire({ ...owner, runId: 'r3' }, workspace, signal)
assert.ok(next)
await next.confirmCleanup()
console.log(
  JSON.stringify({
    offline: true,
    uid: facts.uid,
    network: facts.network,
    noNewPrivileges: facts.nonewpriv,
    ambientCredentialAbsent: !facts.ambient,
    syntheticTokenOnly: facts.plan,
    homeBound: facts.home,
    dockerSocketAbsent: !facts.docker,
    durableQuarantineAcrossInstances: true,
    confirmedCleanupAllowsNextRun: true,
    liveProviderCalls: 0,
  }),
)
