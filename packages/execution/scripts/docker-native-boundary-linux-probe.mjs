// Runs on a disposable trusted Linux Docker host. No provider credentials or external traffic.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmod, mkdtemp, mkdir, rm, writeFile, lstat } from 'node:fs/promises'
import { createServer, connect } from 'node:net'
import { once } from 'node:events'
import { join } from 'node:path'
import { DockerNativeBoundary } from '../dist/personal-subscriptions/docker-native-boundary.js'
import { NativeDomainSupervisor } from '../dist/personal-subscriptions/native-domain-supervisor.js'
import { listenEgressSocket } from '../dist/egress-proxy/server.js'

const image = process.argv[2]
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/)
assert.equal(process.platform, 'linux')
assert.ok(process.getuid() > 0)
const root = await mkdtemp('/tmp/ft-docker-native-')
const privateRoot = join(root, 'private')
const workspace = join(root, 'workspace')
const signal = new AbortController().signal
await mkdir(privateRoot, { mode: 0o700 })
await mkdir(workspace, { mode: 0o700 })
const workspaceCanary = join(workspace, 'canary')
await writeFile(workspaceCanary, 'workspace-only', { mode: 0o600 })
const echo = createServer(socket => socket.pipe(socket))
echo.listen(0, '127.0.0.1')
await once(echo, 'listening')
const admitted = []
const refused = []
const owner = userId => ({
  teamId: 'synthetic-team',
  userId,
  accountId: 'synthetic-' + userId,
  channelId: 'synthetic-channel',
  provider: 'codex',
  runId: 'run-1',
})
const boundary = new DockerNativeBoundary({
  image,
  binaries: { codex: '/usr/local/bin/node' },
  egress: 'unix-egress',
  openEgress: async (_owner, home) => {
    const path = join(home, 'provider-egress.sock')
    const close = await listenEgressSocket(path, {
      admit: async target => {
        // Only the synthetic name and port may reach the host loopback canary.
        if (target.host === 'probe.invalid' && target.port === 443) {
          admitted.push(target.host)
          return '127.0.0.1'
        }
        refused.push(target.host)
        return undefined
      },
      dial: address => connect({ host: address, port: echo.address().port }),
    })
    await chmod(path, 0o600)
    return close
  },
})
const supervisor = new NativeDomainSupervisor(privateRoot, boundary)
const leases = []
const children = []
const docker = promisify(execFile)
const listContainers = async () =>
  (
    await docker('/usr/bin/docker', [
      '--host',
      'unix:///var/run/docker.sock',
      'container',
      'ls',
      '-aq',
      '--no-trunc',
      '--filter',
      'label=com.footag.private-native-domain',
    ])
  ).stdout
    .trim()
    .split('\n')
    .filter(Boolean)

function nativeProbe(otherHome) {
  return String.raw`
const fs=require('node:fs'),net=require('node:net'),http=require('node:http');
const canary=${JSON.stringify(workspaceCanary)},other=${JSON.stringify(join(otherHome, 'member-canary'))};
function direct(){return new Promise(resolve=>{const s=net.connect({host:'192.0.2.10',port:443});s.on('error',error=>resolve(['ENETUNREACH','EHOSTUNREACH','EACCES'].includes(error.code)));s.on('connect',()=>{s.destroy();resolve(false)});s.setTimeout(3000,()=>{s.destroy();resolve(false)})})}
function viaProxy(host){return new Promise((resolve,reject)=>{const p=new URL(process.env.HTTPS_PROXY);const r=http.request({hostname:p.hostname,port:p.port,method:'CONNECT',path:host+':443'});r.on('connect',(res,s)=>{if(res.statusCode!==200){s.destroy();resolve(res.statusCode);return;}s.on('data',d=>{s.destroy();resolve(d.toString())});s.on('error',reject);s.write('synthetic-echo')});r.on('error',reject);r.end()})}
(async()=>{const status=fs.readFileSync('/proc/self/status','utf8');const facts={uid:process.getuid(),network:fs.readdirSync('/sys/class/net'),nonewpriv:/NoNewPrivs:\s*1/.test(status),workspace:fs.existsSync(canary),other:fs.existsSync(other),docker:fs.existsSync('/var/run/docker.sock'),ambient:!!process.env.AMBIENT_SECRET,synthetic:process.env.ACCESS_TOKEN==='synthetic-only',bound:process.cwd()===process.env.HOME,directDenied:await direct(),allowed:await viaProxy('probe.invalid'),denied:await viaProxy('blocked.invalid')};console.log(JSON.stringify(facts));process.stdin.resume()})().catch(()=>process.exit(1));`
}
async function verifyStopDuringRealEgressInitialization() {
  const lateHome = join(root, 'late-egress-home')
  await mkdir(lateHome, { mode: 0o700 })
  const entered = Promise.withResolvers(),
    gate = Promise.withResolvers()
  let closed = 0
  const race = new DockerNativeBoundary({
    image,
    binaries: { codex: '/usr/local/bin/node' },
    egress: 'unix-egress',
    openEgress: async (_owner, home) => {
      entered.resolve()
      await gate.promise
      const path = join(home, 'provider-egress.sock')
      const close = await listenEgressSocket(path, {
        admit: async () => undefined,
        dial: () => {
          throw Error('no dial permitted')
        },
      })
      await chmod(path, 0o600)
      return async () => {
        await close()
        closed++
      }
    },
  })
  const member = owner('late-egress')
  const verifying = race.verify(member, lateHome, signal)
  await entered.promise
  const stopping = race.stop(member, lateHome)
  assert.equal(race.stop(member, lateHome), stopping)
  gate.resolve()
  assert.equal(await verifying, false)
  assert.equal(await stopping, true)
  assert.equal(closed, 1)
  await assert.rejects(lstat(join(lateHome, 'provider-egress.sock')), { code: 'ENOENT' })
  assert.equal(await race.verify(member, lateHome, signal), false)
  const unknown = join(root, 'unknown-home')
  assert.equal(await race.stop(member, unknown), false)
  assert.equal(await race.verify(member, unknown, signal), false)
  console.log('real late egress initialization closed once; owner seals prevent reopen')
}

try {
  assert.deepEqual(
    await listContainers(),
    [],
    'use a dedicated disposable Docker context without existing provider containers',
  )
  const [a, b] = await Promise.all([
    supervisor.acquire(owner('alice'), workspace, signal),
    supervisor.acquire(owner('bob'), workspace, signal),
  ])
  assert.ok(a && b)
  leases.push(a, b)
  await writeFile(join(a.home, 'member-canary'), 'first-member', { mode: 0o600 })
  await writeFile(join(b.home, 'member-canary'), 'second-member', { mode: 0o600 })
  assert.equal(await boundary.verify(owner('bob'), a.home, signal), false)
  const launch = (lease, other) =>
    lease.launch({
      binary: '/usr/local/bin/node',
      home: lease.home,
      provider: 'codex',
      args: ['-e', nativeProbe(other.home)],
      codexToken: 'synthetic-only',
      signal,
    })
  const pair = await Promise.all([launch(a, b), launch(b, a)])
  children.push(...pair)
  const facts = await Promise.all(
    pair.map(async child => JSON.parse((await child.lines[Symbol.asyncIterator]().next()).value)),
  )
  for (const fact of facts)
    assert.deepEqual(fact, {
      uid: process.getuid(),
      network: ['lo'],
      nonewpriv: true,
      workspace: false,
      other: false,
      docker: false,
      ambient: false,
      synthetic: true,
      bound: true,
      directDenied: true,
      allowed: 'synthetic-echo',
      denied: 403,
    })
  assert.equal(admitted.length, 2)
  assert.equal(refused.length, 2)
  const ids = await listContainers()
  assert.equal(ids.length, 2)
  const inspection = (
    await docker('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', 'inspect', ...ids])
  ).stdout
  assert.equal(inspection.includes('synthetic-only'), false)
  const inspected = JSON.parse(inspection)
  assert.ok(
    inspected.every(
      i =>
        i.HostConfig.LogConfig.Type === 'none' &&
        i.HostConfig.NetworkMode === 'none' &&
        i.State.Running,
    ),
  )
  console.log('synthetic isolation and egress checks passed before cleanup')
  // Dispose while children are still running; independent daemon removal kills the whole container.
  await Promise.all([a.confirmCleanup(), b.confirmCleanup()])
  assert.equal(await boundary.verify(owner('alice'), a.home, signal), false)
  leases.length = 0
  assert.deepEqual(await listContainers(), [])
  await verifyStopDuringRealEgressInitialization()
  // Optional second local image deliberately declares an unexpected ENV/volume.
  // The real create/inspect path must reject it before a native child starts.
  const tampered = process.argv[3]
  if (tampered) {
    assert.match(tampered, /^sha256:[a-f0-9]{64}$/)
    const bad = new DockerNativeBoundary({
      image: tampered,
      binaries: { codex: '/usr/local/bin/node' },
      egress: 'none',
    })
    const badLease = await new NativeDomainSupervisor(privateRoot, bad).acquire(
      owner('tampered-image'),
      workspace,
      signal,
    )
    assert.ok(badLease)
    leases.push(badLease)
    await assert.rejects(
      badLease.launch({
        binary: '/usr/local/bin/node',
        home: badLease.home,
        provider: 'codex',
        args: ['-e', 'process.exit(99)'],
        signal,
      }),
      /Private native container refused/,
    )
    await badLease.confirmCleanup()
    leases.pop()
    assert.deepEqual(await listContainers(), [])
    console.log('tampered image profile refused before launch, residual containers zero')
  }
  console.log(
    JSON.stringify({
      offline: true,
      concurrentMembers: facts.length,
      uid: facts[0].uid,
      network: facts[0].network,
      directDenied: true,
      crossMemberCanariesDenied: true,
      workspaceCanaryDenied: true,
      dockerSocketAbsent: true,
      ambientCredentialAbsent: true,
      tokenAbsentFromDockerMetadata: true,
      dockerLogsDisabled: true,
      proxyAllowedSynthetic: admitted.length,
      proxyDeniedSynthetic: refused.length,
      runningContainersRemoved: true,
      lateEgressClosedAndSealed: true,
      liveProviderCalls: 0,
    }),
  )
} finally {
  await Promise.allSettled(children.map(c => c.terminate()))
  const stopped = await Promise.allSettled(leases.map(l => l.confirmCleanup()))
  await new Promise(resolve => echo.close(resolve))
  // Never delete the root if domain cleanup is uncertain.
  if (stopped.every(s => s.status === 'fulfilled') && (await listContainers()).length === 0)
    await rm(root, { recursive: true, force: true })
}
