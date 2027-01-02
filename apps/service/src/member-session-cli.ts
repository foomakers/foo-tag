import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  memberLocalDockerLifecycle,
  memberOwnedPersonalDeployment,
  nativeProviderEgress,
  ownedLocalTerminal,
} from '@learnn/execution'
import { composePersonalSubscriptions, type PersonalSubscriptionScope } from '@learnn/session'
import {
  readMemberPolicy,
  policyMemberStores,
  type MemberSessionPolicy,
  type MemberProviderName,
} from './member-session-policy.js'

async function privatePrompt(file: string, uid: number) {
  if (!isAbsolute(file) || (await realpath(file)) !== file) throw Error('Private prompt refused')
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.uid !== uid || info.mode & 0o077 || info.size > 1024 * 1024)
      throw Error('Private prompt refused')
    const prompt = await handle.readFile('utf8')
    if (!prompt.trim() || prompt.length > 1024 * 1024) throw Error('Private prompt refused')
    return prompt
  } finally {
    await handle.close()
  }
}
function scope(
  policy: MemberSessionPolicy,
  provider: MemberProviderName,
): PersonalSubscriptionScope {
  const { identity: member } = policy
  return {
    user: { teamId: member.teamId, userId: member.userId },
    channelId: member.channelId,
    accountId: member.accountId,
    provider,
    runId: randomUUID(),
  }
}

/** Load SQLite only on the provisioning host, not the dedicated member runner. */
async function provision(database: string, template: string) {
  const { provisionMemberPolicy } = await import('./member-session-provision.js')
  console.log(JSON.stringify(await provisionMemberPolicy(database, template), null, 2))
}

async function buildDeployment(
  file: string,
  policy: MemberSessionPolicy,
  provider: MemberProviderName,
  current: () => Promise<boolean>,
) {
  const selected = policy.providers[provider]
  if (!selected) throw Error('Member session unavailable')
  return memberOwnedPersonalDeployment({
    member: policy.identity,
    privateRoot: policy.privateRoot,
    boundary: {
      image: selected.image,
      egress: 'unix-egress',
      openEgress: nativeProviderEgress({ [provider]: selected.hosts }),
    },
    lifecycle: await memberLocalDockerLifecycle(file),
    ...(provider === 'claude-code'
      ? { claude: { binary: selected.binary, model: selected.model } }
      : {
          codex: {
            binary: selected.binary,
            model: selected.model,
            hostId: selected.hostId!,
            appVersion: selected.appVersion!,
          },
        }),
    providerApproved: current,
    workspace: async () => ({
      workspaceDir: policy.workspaceDir,
      workspaceImage: policy.workspaceImage,
    }),
  })
}

async function prepare(file: string, provider: MemberProviderName) {
  const { policy, hash } = await readMemberPolicy(file)
  const selected = policy.providers[provider]
  const member = policy.identity
  if (
    !policy.enabled ||
    !selected ||
    process.platform !== 'linux' ||
    process.getuid?.() !== member.uid ||
    process.geteuid?.() !== member.uid ||
    !ownedLocalTerminal(member)
  )
    throw Error('Member session unavailable')
  const current = async () => {
    try {
      return (await readMemberPolicy(file)).hash === hash
    } catch {
      return false
    }
  }
  const deployment = await buildDeployment(file, policy, provider, current)
  return {
    current,
    policy,
    sessions: composePersonalSubscriptions(policyMemberStores(policy, current), deployment),
    request: scope(policy, provider),
  }
}

async function run(file: string, provider: MemberProviderName, promptFile: string) {
  const { current, policy, sessions, request } = await prepare(file, provider)
  const prompt = await privatePrompt(promptFile, policy.identity.uid)
  let revoked = false
  let cleanup: ReturnType<typeof sessions.revokeProvider> | undefined
  const revoke = () => {
    revoked = true
    return (cleanup ??= sessions.revokeProvider(request))
  }
  const signal = () => {
    void revoke()
  }
  const timer = setInterval(() => {
    void current().then(valid => {
      if (!valid) void revoke()
    })
  }, 500).unref()
  process.on('SIGINT', signal)
  process.on('SIGTERM', signal)
  try {
    const valid = await current()
    if (!valid || revoked) throw Error('Member session unavailable')
    const connected = await sessions.connect(request)
    if (connected !== 'connected' || revoked) throw Error('Member session unavailable')
    const result = await sessions.run(request, prompt)
    if (result !== 'completed' || revoked) throw Error('Member session unavailable')
  } finally {
    clearInterval(timer)
    try {
      await requireCleanup(revoke)
    } finally {
      process.removeListener('SIGINT', signal)
      process.removeListener('SIGTERM', signal)
    }
  }
  console.log('Member session completed')
}
async function requireCleanup(revoke: () => Promise<string>) {
  if ((await revoke()) !== 'disconnected')
    throw Error('Member session cleanup unconfirmed; do not retry')
}

function validProvider(value: string | undefined): value is MemberProviderName {
  return value === 'claude-code' || value === 'codex'
}

/** Foreground-only dedicated member CLI. No credentials or provider session material in CLI arguments. */
async function main(args: string[]) {
  const [command, file, provider, prompt] = args
  if (command === 'provision' && args.length === 3 && file && provider)
    return provision(file, provider)
  if (command === 'run' && file && validProvider(provider) && prompt && args.length === 4)
    return run(file, provider, prompt)
  throw Error(
    'Usage: member-session provision <identity-db> <template-json> | run <root-policy-json> <claude-code|codex> <private-prompt-file>',
  )
}
try {
  await main(process.argv.slice(2))
} catch (error) {
  // No provider diagnostics or underlying paths, input, account or token data are printed.
  const message = error instanceof Error ? error.message : ''
  console.error(
    message.startsWith('Usage:')
      ? message
      : message === 'Member session cleanup unconfirmed; do not retry'
        ? message
        : 'Member session unavailable; check provisioned policy, identity and private terminal',
  )
  process.exitCode = 1
}
