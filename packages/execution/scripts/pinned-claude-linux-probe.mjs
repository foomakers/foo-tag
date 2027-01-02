// Offline, on a disposable Linux host with an already verified native image.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { DockerNativeBoundary } from '../dist/personal-subscriptions/docker-native-boundary.js'
import { pinnedCodexVersion } from '../dist/personal-subscriptions/codex-broker-run.js'
import { pinnedClaudeCodeVersion } from '../dist/personal-subscriptions/claude-broker-run.js'

const [image, codex] = process.argv.slice(2)
assert.ok(codex === undefined || codex === '--with-codex')
assert.equal(process.platform, 'linux')
assert.ok(process.getuid() > 0)
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/)
const root = await mkdtemp('/tmp/ft-claude-proof-')
const signal = AbortSignal.timeout(25_000)
const binary = '/usr/local/bin/claude'
const boundary = new DockerNativeBoundary({
  image,
  binaries: { 'claude-code': binary, ...(codex && { codex: '/usr/local/bin/codex' }) },
  egress: 'none',
})
const docker = promisify(execFile)
const domains = await Promise.all(
  ['alice', 'bob', ...(codex ? ['carol'] : [])].map(async userId => {
    const owner = {
      userId,
      accountId: userId,
      teamId: 'test-team',
      channelId: 'test-channel',
      provider: userId === 'carol' ? 'codex' : 'claude-code',
      runId: userId,
    }
    const home = join(root, userId)
    await mkdir(home, { mode: 0o700 })
    await chmod(home, 0o700)
    await writeFile(join(home, 'member-canary'), userId, { mode: 0o600 })
    return { home, owner, executable: owner.provider === 'codex' ? '/usr/local/bin/codex' : binary }
  }),
)

async function native({ owner, home, executable }, args) {
  const child = await boundary.launch(owner, {
    provider: owner.provider,
    binary: executable,
    home,
    args,
    signal,
  })
  const output = []
  try {
    child.close()
    for await (const line of child.lines) output.push(line)
    return { output: output.join('\n'), code: await child.wait() }
  } finally {
    await child.terminate()
  }
}

try {
  const canary = join(root, 'workspace-canary')
  await writeFile(canary, 'synthetic-workspace-only')
  for (const domain of domains)
    assert.equal(await boundary.verify(domain.owner, domain.home, signal), true)
  for (const domain of domains) {
    for (const peer of domains.filter(peer => peer !== domain))
      assert.equal(await boundary.verify(peer.owner, domain.home, signal), false)
    if (domain.owner.provider === 'codex') {
      assert.deepEqual(await native(domain, ['--version']), { output: pinnedCodexVersion, code: 0 })
      continue
    }
    assert.deepEqual(await native(domain, ['--version']), {
      output: pinnedClaudeCodeVersion,
      code: 0,
    })
    const status = await native(domain, ['auth', 'status'])
    assert.notEqual(status.code, 0)
    const report = JSON.parse(status.output)
    assert.equal(report.loggedIn, false)
    assert.equal(report.configDirectory, domain.home)
    const login = await native(domain, ['auth', 'login', '--help'])
    assert.equal(login.code, 0)
    assert.match(login.output, /--claudeai/)
    assert.match(login.output, /--console/)
  }
  const handles = []
  try {
    for (const { owner, home, executable } of domains) {
      handles.push(
        await boundary.launch(owner, {
          provider: owner.provider,
          binary: executable,
          home,
          args:
            owner.provider === 'codex'
              ? ['app-server', '--listen', 'stdio://']
              : [
                  '-p',
                  '--input-format',
                  'stream-json',
                  '--output-format',
                  'stream-json',
                  '--verbose',
                  '--tools',
                  '',
                  '--strict-mcp-config',
                  '--mcp-config',
                  '{"mcpServers":{}}',
                ],
          signal,
        }),
      )
    }
    let containers = []
    for (let attempt = 0; attempt < 20 && containers.length !== domains.length; attempt++) {
      const { stdout } = await docker('/usr/bin/docker', [
        'ps',
        '-q',
        '--filter',
        'label=com.footag.private-native-domain',
      ])
      containers = stdout.trim().split('\n').filter(Boolean)
      if (containers.length !== domains.length)
        await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(containers.length, domains.length)
    for (const id of containers) {
      const [container] = JSON.parse((await docker('/usr/bin/docker', ['inspect', id])).stdout)
      const own = container.Config.WorkingDir
      const peers = domains.filter(domain => domain.home !== own).map(domain => domain.home)
      assert.equal(peers.length, domains.length - 1)
      await docker('/usr/bin/docker', [
        'exec',
        id,
        '/bin/sh',
        '-ec',
        'test "$(ls /sys/class/net)" = lo; test -r "$1/member-canary"; ' +
          'test ! -e /var/run/docker.sock; shift; for path; do test ! -e "$path"; done',
        'probe',
        own,
        canary,
        ...peers,
      ])
    }
  } finally {
    await Promise.all(handles.map(handle => handle.terminate()))
  }
  for (const { owner, home } of domains) assert.equal(await boundary.stop(owner, home), true)
  assert.equal(
    (
      await docker('/usr/bin/docker', [
        'ps',
        '-aq',
        '--filter',
        'label=com.footag.private-native-domain',
      ])
    ).stdout.trim(),
    '',
  )
  assert.equal((await readdir(root)).length, domains.length + 1)
  console.log(
    'Pinned native Linux probe passed: ' +
      (codex ? 'Claude and Codex' : 'Claude') +
      ' versions, Claude auth status/options, simultaneous private homes, network, mounts and teardown',
  )
} finally {
  await Promise.allSettled(domains.map(({ owner, home }) => boundary.stop(owner, home)))
  await rm(root, { recursive: true, force: true })
}
