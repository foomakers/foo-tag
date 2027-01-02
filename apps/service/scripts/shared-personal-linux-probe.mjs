// Disposable Linux only. Real broker/IPC/Docker; exclusively synthetic provider grants and stores.
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { appendFile, link, writeFile, readFile, readdir, unlink, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { memberLocalDockerLifecycle, sharedPersonalDeployment } from '@learnn/execution'
import { composeSharedPersonalBroker } from '../dist/runner/personal-broker.js'
import { personalBrokerClient } from '../dist/runner/personal-broker-wire.js'
import { MemoryPersonalRevocations } from '../dist/runner/personal-revocations.js'
import {
  dispatchPersonal,
  parsePersonalCommand,
  admitPersonalRequest,
} from '../dist/runner/personal-request.js'
import { handoffPersonal } from '../dist/runner/handoff.js'
import { InMemoryRunQueue } from '../dist/runner/queue.js'
import { executeRequest } from '../dist/runner/execute.js'
import { encodeRequest, decodeRequest } from '../dist/runner/request.js'
import {
  memberTerminalIdentity,
  registeredPersonalMember,
  sharedCodexSignIn,
} from '../dist/runner/personal-member-terminal.js'
import { parsePersonalBrokerPolicy } from '../dist/runner/personal-broker-policy.js'
import { personalChannelPolicy } from '../dist/runner/personal-channel-policy.js'
import { authorizeSharedCodex } from '../dist/shared-codex-login.js'
import {
  memberRegistration,
  memberUid,
  vmHostId,
  syntheticIssuer,
  syntheticMemberLogin,
} from './offline-codex-oauth.mjs'
import { codexModel, pinnedClaude, pinnedProviderEgress } from './offline-pinned-providers.mjs'

const [mode, root, socket, nativeImage, workspaceImage, runtime] = process.argv.slice(2)
const pinned = runtime === 'pinned'
let codexToken
const workspace = join(root, 'repo'),
  state = join(root, 'state'),
  homes = join(root, 'homes'),
  canary = join(root, 'canary')
const identities = { alice: 'a-account', bob: 'b-account' }
const docker = promisify(execFile)
async function outputIds() {
  const args = ['--host', 'unix:///var/run/docker.sock', 'container', 'ls', '-aq']
  const workspaceContainers = pinned
    ? (await docker('/usr/bin/docker', [...args, '--filter', 'ancestor=' + workspaceImage])).stdout
    : ''
  return (
    workspaceContainers +
    (
      await docker('/usr/bin/docker', [
        ...args,
        '--filter',
        'label=com.footag.private-native-domain',
      ])
    ).stdout
  ).trim()
}
function claudeFixture() {
  if (pinned) return pinnedClaude(root)
  return {
    binary: '/usr/local/bin/synthetic-claude',
    model: 'synthetic',
    approvalReference: 'offline-synthetic-only',
    terminal: async binding => ({
      ...binding,
      binary: '/usr/local/bin/synthetic-claude',
      login: async signal => {
        assert.equal(binding.owner.userId, 'alice')
        if (signal.aborted) return false
        // Test-only synthetic consent marker; not real hosted login.
        await writeFile(join(binding.home, 'fixture-grant'), 'synthetic-only', { mode: 0o600 })
        return !signal.aborted
      },
    }),
  }
}
function codexFixture(enabled, member, { binary, model, appVersion, approvalReference }) {
  const send =
    enabled &&
    syntheticIssuer(
      token => {
        codexToken = token
      },
      async () => {
        codexToken = undefined
        if (pinned) await appendFile(join(root, 'codex-revocations'), 'revoke\n', { mode: 0o600 })
      },
    )
  return {
    binary,
    model,
    appVersion,
    approvalReference,
    signIn: () =>
      sharedCodexSignIn(
        member,
        vmHostId,
        send ||
          (() => {
            throw Error('Disabled provider reached OAuth')
          }),
      ),
  }
}
function brokerPolicy(enabled, claude) {
  const approvalReference = 'offline-synthetic-only'
  return parsePersonalBrokerPolicy({
    version: 1,
    ...(enabled && { enabled }),
    nativeImage,
    privateRoot: homes,
    channelStateRoot: state,
    channels: [
      {
        teamId: 'team',
        channelId: 'channel',
        repo: 'org/repo',
        workspaceDir: workspace,
        workspaceImage,
      },
    ],
    claude: {
      binary: claude.binary,
      model: claude.model,
      approvalReference,
      hosts: ['api.anthropic.com'],
      members: [{ uid: 27502, teamId: 'team', userId: 'alice', accountId: identities.alice }],
    },
    codex: {
      flow: 'siwc-open-source-vm',
      binary: pinned ? '/usr/local/bin/codex' : '/usr/local/bin/synthetic-codex',
      model: pinned ? codexModel : 'synthetic',
      approvalReference,
      hostId: vmHostId,
      appVersion: '0.1.0',
      members: [
        {
          uid: memberUid,
          teamId: 'team',
          userId: 'bob',
          accountId: identities.bob,
          registration: memberRegistration,
        },
      ],
    },
  })
}
async function broker(enabled) {
  assert.equal(process.platform, 'linux')
  assert.ok(process.getuid() > 0)
  assert.equal(process.env.AWS_ACCESS_KEY_ID, undefined)
  const claude = claudeFixture()
  const policy = brokerPolicy(enabled, claude)
  assert.equal(policy.enabled, enabled)
  const claudeMember = memberTerminalIdentity(policy.claude.members)
  const codexMember = registeredPersonalMember(policy.codex.members, 'codex')
  const server = createServer()
  const controller = await composeSharedPersonalBroker(
    {
      privateRoot: policy.privateRoot,
      channelStateRoot: policy.channelStateRoot,
      channels: policy.channels,
      boundary: pinned
        ? {
            image: policy.nativeImage,
            egress: 'unix-egress',
            openEgress: pinnedProviderEgress(root, () => codexToken),
          }
        : { image: policy.nativeImage, egress: 'none' },
      lifecycle: await memberLocalDockerLifecycle(canary),
      claude,
      codex: codexFixture(policy.enabled, codexMember, policy.codex),
    },
    server,
    { uid: 0, inherited: { path: socket, fd: 3 } },
    {
      enabled: policy.enabled,
      memberAllowed: owner =>
        Boolean(owner.provider === 'codex' ? codexMember(owner) : claudeMember(owner)),
    },
  )
  server.listen({ fd: 3 })
  await once(server, 'listening')
  console.log('Synthetic broker ready (nonroot; inherited root socket)', server.address())
  process.once('SIGTERM', () => {
    void controller.shutdown().then(() => server.close())
  })
}
function memberEvent(userId, text, sequence) {
  return {
    teamId: 'team',
    channelId: 'channel',
    eventId: 'event-' + sequence,
    userId,
    text,
    ts: String(sequence),
    threadTs: 'shared-thread',
    addressed: true,
  }
}
function fixtureStores() {
  return {
    allowlist: {
      isAllowed: async (channel, user) => channel === 'channel' && Object.hasOwn(identities, user),
    },
    identityLinks: {
      findByChatUser: async ({ userId }) => ({
        generation: 7,
        account: { id: identities[userId], email: '' },
      }),
      findByAccount: async (teamId, id) => ({
        teamId,
        userId: Object.keys(identities).find(key => identities[key] === id),
      }),
    },
  }
}
async function connectCodex(request, signal) {
  const helper = fileURLToPath(new URL('../src/runner/personal-terminal.py', import.meta.url))
  const options = syntheticMemberLogin(signal)
  const { uid } = await stat(homes)
  const channel = spawn(
    '/usr/bin/setpriv',
    [
      '--reuid',
      String(memberUid),
      '--regid',
      String(memberUid),
      '--clear-groups',
      '/usr/bin/python3',
      '-I',
      helper,
      'member',
      String(uid),
    ],
    {
      env: {
        SSH_ORIGINAL_COMMAND: `codex ${request.teamId} ${request.personal.channelId} ${request.id}`,
      },
      stdio: ['pipe', 'pipe', 'ignore'],
      signal,
    },
  )
  channel.stdin.on('error', () => {})
  const accepted = once(channel, 'close').then(
    ([code]) => code === 0,
    () => false,
  )
  try {
    return await authorizeSharedCodex(
      { input: channel.stdout, output: channel.stdin, accepted },
      options,
    )
  } finally {
    channel.kill()
  }
}

async function runQueuedTurn(item, enabled, dependencies) {
  const abort = new AbortController()
  const personal = item.request.personal
  const signing =
    enabled && personal.provider === 'codex' && personal.userId === 'bob'
      ? connectCodex(
          item.request,
          AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]),
        ).catch(() => false)
      : undefined
  try {
    await executeRequest(dependencies, decodeRequest(encodeRequest(item.request)))
    if (signing) assert.equal(await signing, true)
  } finally {
    abort.abort()
    await signing
  }
}

function setupControl(enabled = false) {
  assert.equal(process.getuid(), 0)
  const stores = fixtureStores()
  const revocations = new MemoryPersonalRevocations(),
    queue = new InMemoryRunQueue(),
    records = new Map(),
    replies = []
  const runs = {
    putThreadRun: async row => records.set(row.id, row),
    endThreadRun: async id => records.delete(id),
  }
  const repositories = async () => ({ allowed: ['org/repo'], defaultRepo: 'org/repo' })
  const approved = async (...args) => channelPolicy.approved(...args)
  const client = personalBrokerClient(socket, 0, request =>
    admitPersonalRequest(
      {
        stores,
        revocations,
        repositories,
        approved: ({ teamId, personal }) => approved(personal.provider, teamId, personal.channelId),
      },
      request,
    ),
  )
  const ingress = {
    stores,
    repositories,
    revocations,
    approved,
    enqueue: handoffPersonal({ queue, starter: { start: async () => {} }, runs }),
  }
  async function submit(user, text, seq) {
    const e = memberEvent(user, text, seq)
    return dispatchPersonal(ingress, e, parsePersonalCommand(text))
  }
  async function executeOne(item) {
    await runQueuedTurn(item, enabled, {
      personal: client,
      runs,
      publisher: {
        publishInThread: async reply => {
          replies.push(reply)
          console.log(reply.text)
        },
      },
    })
    await queue.delete(item.receipt)
  }
  return { submit, executeOne, queue, replies, records, client, revocations }
}

const channelPolicy = personalChannelPolicy({
  PERSONAL_SUBSCRIPTIONS_ENABLED: 'true',
  PERSONAL_SUBSCRIPTION_CODEX_APPROVAL: 'offline-synthetic-only',
  PERSONAL_SUBSCRIPTION_CHANNELS: JSON.stringify([
    { teamId: 'team', channelId: 'channel', providers: ['claude-code', 'codex'] },
  ]),
})
async function waitForLease() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const folders = await readdir(state)
    if (folders.length && (await readdir(join(state, folders[0]))).includes('active')) return
    await new Promise(r => setTimeout(r, 50))
  }
  throw Error('First channel admission not observed')
}
async function initialTurns({ submit, executeOne, queue, replies }) {
  assert.equal(await submit('alice', 'personal claude-code WRITE-A', 1), 'queued')
  assert.equal(await submit('bob', 'personal codex READ-B', 2), 'queued')
  const first = await queue.receive(2)
  assert.equal(first.length, 2)
  // SQS submissions are concurrent; prove Alice was admitted first rather than assuming
  // two independent socket connections arrive in invocation order.
  const alice = executeOne(first[0])
  await waitForLease()
  await Promise.all([alice, executeOne(first[1])])
  assert.equal(await readFile(join(workspace, 'shared.txt'), 'utf8'), 'alice-wrote')
  if (pinned) assert.equal(await readFile(join(workspace, 'codex-proof.txt'), 'utf8'), 'bob-wrote')
  assert.ok(replies.some(r => r.text === 'Alice wrote the shared file.'))
  assert.ok(replies.some(r => r.text === 'Bob read Alice’s shared file.'))
  assert.equal(await outputIds(), '')
  assert.deepEqual(await readdir(homes), [])
}
async function waitForPending() {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await readFile(join(workspace, 'pending.txt'))
      break
    } catch {
      await new Promise(r => setTimeout(r, 100))
    }
  }
  assert.equal(await readFile(join(workspace, 'pending.txt'), 'utf8'), 'started')
}
async function revokeTurns({ submit, executeOne, queue, replies, records }) {
  assert.equal(await submit('alice', 'personal claude-code PENDING-A', 3), 'queued')
  const [pending] = await queue.receive(1)
  const work = executeOne(pending)
  await waitForPending()
  assert.equal(await submit('alice', 'personal revoke claude-code', 4), 'revoked')
  assert.equal(await submit('bob', 'personal codex CONTINUE-B', 5), 'queued')
  const [bob] = await queue.receive(1)
  await Promise.all([work, executeOne(bob)])
  assert.equal(replies.at(-1).text, 'Bob read Alice’s shared file.')
  assert.equal(await outputIds(), '')
  assert.deepEqual(await readdir(homes), [])
  const folders = await readdir(state)
  assert.equal(folders.length, 1)
  const shared = JSON.parse(await readFile(join(state, folders[0], 'conversation.json'), 'utf8'))
  assert.equal(shared.turns.length, 4)
  assert.equal(shared.turns[2].completed, false)
  assert.ok(
    !JSON.stringify(shared).includes('synthetic-renewable') &&
      !JSON.stringify(shared).includes('synthetic-private-thread-bob') &&
      !JSON.stringify(shared).includes('synthetic-claude-member-grant'),
  )
  assert.equal(records.size, 0)
  assert.ok(replies.every(reply => reply.text !== 'Synthetic interrupted turn'))
  console.log(
    'PASS: same channel workspace + conversation, separate provider/member grants, two simultaneous submissions ordered, Alice revoke leaves Bob working, native homes/containers removed; no real provider calls',
  )
}
async function stopTurns({ submit, executeOne, queue, replies, client }) {
  await unlink(join(workspace, 'pending.txt'))
  assert.equal(await submit('alice', 'personal claude-code PENDING-A', 6), 'queued')
  const [pending] = await queue.receive(1)
  const running = executeOne(pending)
  await waitForPending()
  const request = pending.request
  await client.stop({
    teamId: request.teamId,
    channelId: request.personal.channelId,
    threadTs: request.threadTs,
    runId: request.id,
  })
  await running
  assert.equal(await outputIds(), '')
  assert.deepEqual(await readdir(homes), [])
  assert.equal(await submit('bob', 'personal codex CONTINUE-B', 7), 'queued')
  const [bob] = await queue.receive(1)
  // A delayed stop for Alice's exact reservation must not cancel Bob.
  await client.stop({
    teamId: request.teamId,
    channelId: request.personal.channelId,
    threadTs: request.threadTs,
    runId: request.id,
  })
  await executeOne(bob)
  assert.equal(replies.at(-1).text, 'Bob read Alice’s shared file.')
  assert.equal(await outputIds(), '')
  assert.deepEqual(await readdir(homes), [])
  console.log(
    'PASS: exact root IPC stop terminates active native work; subsequent member continues',
  )
}
async function durableStop({ submit, executeOne, queue, replies, revocations }) {
  assert.equal(await submit('alice', 'personal claude-code PENDING-A', 8), 'queued')
  await revocations.stopThread({ teamId: 'team', channelId: 'channel', threadTs: 'shared-thread' })
  const [cancelled] = await queue.receive(1)
  await executeOne(cancelled)
  assert.match(replies.at(-1).text, /unavailable/)
  assert.equal(await outputIds(), '')
  assert.deepEqual(await readdir(homes), [])
  assert.equal(await submit('bob', 'personal codex CONTINUE-B', 9), 'queued')
  const [bob] = await queue.receive(1)
  await executeOne(bob)
  assert.equal(replies.at(-1).text, 'Bob read Alice’s shared file.')
  assert.equal(await outputIds(), '')
  assert.deepEqual(await readdir(homes), [])
  console.log(
    'PASS: durable stop seal before queue receipt refuses old turn; new shared-thread turn continues',
  )
}
async function workspaceEntries({ submit, executeOne, queue, replies }) {
  const externalLink = join(workspace, 'external-link')
  const socketPath = join(workspace, 'host.sock')
  const hostSocket = createServer()
  await link(canary, externalLink)
  try {
    assert.equal(await submit('alice', 'personal claude-code WRITE-A', 10), 'queued')
    await executeOne((await queue.receive(1))[0])
    assert.match(replies.at(-1).text, /unavailable/)
  } finally {
    await unlink(externalLink)
  }
  hostSocket.listen(socketPath)
  await once(hostSocket, 'listening')
  try {
    assert.equal(await submit('bob', 'personal codex CONTINUE-B', 11), 'queued')
    await executeOne((await queue.receive(1))[0])
    assert.match(replies.at(-1).text, /unavailable/)
  } finally {
    await new Promise((resolve, reject) =>
      hostSocket.close(error => (error ? reject(error) : resolve())),
    )
  }
  assert.equal(await outputIds(), '')
  assert.deepEqual(await readdir(homes), [])
  assert.equal(await submit('alice', 'personal claude-code WRITE-A', 12), 'queued')
  await executeOne((await queue.receive(1))[0])
  assert.equal(replies.at(-1).text, 'Alice wrote the shared file.')
  assert.equal(await submit('bob', 'personal codex CONTINUE-B', 13), 'queued')
  await executeOne((await queue.receive(1))[0])
  assert.equal(replies.at(-1).text, 'Bob read Alice’s shared file.')
  console.log(
    'PASS: workspace hard link and host socket refused, both private homes cleaned, clean workspace readmitted',
  )
}
async function verifyRefusedRuns(setup, requests) {
  for (const [member, provider, seq] of requests) {
    assert.equal(await setup.submit(member, 'personal ' + provider + ' WRITE-A', seq), 'queued')
    await setup.executeOne((await setup.queue.receive(1))[0])
    assert.match(setup.replies.at(-1).text, /unavailable/)
    assert.deepEqual(await readdir(state), [])
    assert.deepEqual(await readdir(homes), [])
  }
}
async function disabledControl() {
  await verifyRefusedRuns(setupControl(), [
    ['alice', 'claude-code', 93],
    ['bob', 'codex', 94],
  ])
  assert.equal(await outputIds(), '')
  console.log('PASS: default-off broker refused both configured providers before custody or work')
}
async function control() {
  const setup = setupControl(true)
  await verifyRefusedRuns(setup, [
    ['bob', 'claude-code', 91],
    ['alice', 'codex', 92],
  ])
  console.log(
    'PASS: provider policy rejects unassigned members before acquiring workspace or custody',
  )
  setup.replies.length = 0
  await initialTurns(setup)
  await revokeTurns(setup)
  await stopTurns(setup)
  await durableStop(setup)
  await workspaceEntries(setup)
  if (pinned) {
    assert.equal(await readFile(join(root, 'claude-logouts'), 'utf8'), 'logout\n'.repeat(5))
    assert.equal(await readFile(join(root, 'codex-revocations'), 'utf8'), 'revoke\n'.repeat(6))
    assert.deepEqual(await readdir(homes), [])
    assert.equal(await outputIds(), '')
    console.log(
      'PASS: all five native Claude logouts and six Codex revocations confirmed before home and container cleanup',
    )
  }
}
async function aliasProbe() {
  const config = {
    privateRoot: homes,
    channelStateRoot: state,
    channels: [
      { teamId: 'team', channelId: 'a', repo: 'org/repo', workspaceDir: workspace, workspaceImage },
      {
        teamId: 'team',
        channelId: 'b',
        repo: 'org/repo',
        workspaceDir: join(root, 'alias'),
        workspaceImage,
      },
    ],
    boundary: { image: nativeImage, egress: 'none' },
    lifecycle: await memberLocalDockerLifecycle(canary),
    approved: async () => false,
  }
  await assert.rejects(sharedPersonalDeployment(config), /overlap/)
  console.log('PASS: real mounted shared-directory alias refused')
}
if (mode === 'broker' || mode === 'disabled-broker') await broker(mode === 'broker')
else if (mode === 'control') await control()
else if (mode === 'disabled-control') await disabledControl()
else if (mode === 'alias') await aliasProbe()
else throw Error('offline modes only')
