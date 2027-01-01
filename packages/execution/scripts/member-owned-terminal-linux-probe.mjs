// Run only on a disposable member-owned Linux Docker host, using the synthetic native image below.
// No real provider login, no external traffic, no credentials. Invoke inside a real private PTY.
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { memberOwnedPersonalDeployment } from '../dist/personal-subscriptions/member-owned-deployment.js'
import { composePersonalSubscriptions } from '../../session/dist/personal-provider-composition.js'
import { DockerLifecycle } from '../dist/docker-pi/docker-lifecycle.js'
import { NodeDockerRuntime } from '../dist/docker-pi/node-docker-runtime.js'
import { openLocalCodexBrowser } from '../dist/personal-subscriptions/member-local-browser.js'
import { ownedLocalTerminal } from '../dist/personal-subscriptions/member-local-terminal.js'

const [image, workspaceImage] = process.argv.slice(2)
for (const id of [image, workspaceImage]) assert.match(id ?? '', /^sha256:[a-f0-9]{64}$/)
const member = { uid: process.getuid(), teamId: 'offline-team', userId: 'alice', accountId: 'a' }
assert.ok(ownedLocalTerminal(member), 'a real member-owned PTY is required')
// The offline disposable host deliberately has no desktop/browser provider path.
assert.ok(!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)
await assert.rejects(
  openLocalCodexBrowser(
    member,
    new URL(
      'https://auth.openai.com/api/accounts/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1234%2Fauth%2Fcallback',
    ),
    new AbortController().signal,
  ),
  /desktop unavailable/,
)
const root = await mkdtemp('/tmp/ft-member-pty-')
const privateRoot = join(root, 'private'),
  workspaceDir = join(root, 'repo'),
  database = join(root, 'database')
await mkdir(privateRoot, { mode: 0o700 })
await mkdir(workspaceDir, { mode: 0o700 })
await writeFile(database, 'synthetic database canary', { mode: 0o600 })
const owner = {
  teamId: member.teamId,
  userId: member.userId,
  accountId: member.accountId,
  channelId: 'local',
  provider: 'claude-code',
  runId: 'probe',
}
const docker = promisify(execFile)
const dockerExec = async (args, input) => {
  // Workspace runtime uses the same fixed local daemon and no ambient settings.
  assert.equal(input, undefined)
  return (
    await docker('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', ...args], {
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: '/nonexistent',
        DOCKER_CONFIG: '/nonexistent',
      },
      maxBuffer: 4 * 1024 * 1024,
      timeout: 30000,
    })
  ).stdout
}
let approved = false
let generation = 1
const config = {
  member,
  privateRoot,
  boundary: { image, egress: 'none' },
  lifecycle: new DockerLifecycle(new NodeDockerRuntime(dockerExec, database)),
  claude: { binary: '/usr/local/bin/synthetic-claude', model: 'synthetic-only' },
  providerApproved: async () => approved,
  workspace: async () => ({ workspaceDir, workspaceImage }),
}
const deployment = memberOwnedPersonalDeployment(config)
const accounts = { alice: 'a', bob: 'b' }
const stores = {
  allowlist: { isAllowed: async () => true },
  identityLinks: {
    findByChatUser: async user => ({ account: { id: accounts[user.userId] }, generation }),
    findByAccount: async (teamId, id) => ({ teamId, userId: id === 'a' ? 'alice' : 'bob' }),
  },
}
const sessions = composePersonalSubscriptions(stores, deployment)
const request = {
  user: { teamId: owner.teamId, userId: owner.userId },
  accountId: owner.accountId,
  channelId: owner.channelId,
  provider: owner.provider,
  runId: owner.runId,
}
async function waitForNativeTerminal() {
  // Observe the actual isolated TTY process without inspecting its input or output.
  for (let attempt = 0; attempt < 100; attempt++) {
    const ids = (
      await dockerExec([
        'container',
        'ls',
        '-q',
        '--filter',
        'label=com.footag.private-native-domain',
      ])
    )
      .trim()
      .split('\n')
      .filter(Boolean)
    for (const id of ids) {
      const tty = await dockerExec(['inspect', '--format', '{{.Config.Tty}}', id]).catch(() => '')
      if (tty.trim() === 'true') return true
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return false
}
try {
  assert.equal(await composePersonalSubscriptions(stores).connect(request), 'unavailable')
  assert.equal(await sessions.connect(request), 'sign-in-required')
  approved = true
  assert.equal(
    await sessions.connect({
      ...request,
      user: { ...request.user, userId: 'bob' },
      accountId: 'b',
    }),
    'sign-in-required',
  )
  assert.equal(await sessions.connect(request), 'connected')
  assert.equal(await sessions.connect({ ...request, runId: 'another' }), 'sign-in-required')
  assert.equal(await sessions.run(request, 'synthetic only, no provider request'), 'completed')
  assert.equal(await sessions.run(request, 'second run refused'), 'sign-in-required')
  assert.equal(await sessions.disconnect(request), 'disconnected')
  const revocation = { ...request, runId: 'revocation' }
  assert.equal(await sessions.connect(revocation), 'connected')
  assert.equal(await sessions.revokeProvider(revocation), 'disconnected')
  assert.equal(await sessions.run(revocation, 'revoked'), 'sign-in-required')
  const relink = { ...request, runId: 'relinked' }
  assert.equal(await sessions.connect(relink), 'connected')
  generation++
  assert.equal(await sessions.run(relink, 'generation changed'), 'sign-in-required')
  const waiting = composePersonalSubscriptions(
    stores,
    memberOwnedPersonalDeployment({
      ...config,
      claude: { ...config.claude, binary: '/usr/local/bin/synthetic-claude-pending' },
    }),
  )
  const pendingRequest = { ...request, runId: 'pending-native-login' }
  const opening = waiting.connect(pendingRequest)
  try {
    assert.ok(await waitForNativeTerminal(), 'native login did not attach')
  } finally {
    assert.equal(await waiting.revokeProvider(pendingRequest), 'disconnected')
    assert.equal(await opening, 'sign-in-required')
  }
  assert.equal(
    (
      await dockerExec([
        'container',
        'ls',
        '-aq',
        '--filter',
        'label=com.footag.private-native-domain',
      ])
    ).trim(),
    '',
  )
  // Empty private root proves both native login home and owner lease removed.
  const { readdir } = await import('node:fs/promises')
  assert.deepEqual(await readdir(privateRoot), [])
  console.log(
    'PASS: local PTY native login; unapproved/cross-member/duplicate refused; real workspace; one-use; revocation/relink/pending PTY; logout and lease removed',
  )
} finally {
  assert.equal(await sessions.revokeProvider(request), 'disconnected')
  await rm(root, { recursive: true, force: true })
}
