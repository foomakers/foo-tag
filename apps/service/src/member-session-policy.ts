import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, normalize } from 'node:path'
import { createHash } from 'node:crypto'
import type { PersonalMemberStores } from '@learnn/collaboration'

export const maxPolicyLifetime = 60 * 60_000
const digest = /^sha256:[a-f0-9]{64}$/
const identifier = /^[A-Za-z0-9_.:-]{1,128}$/
const providers = ['claude-code', 'codex'] as const
export type MemberProviderName = (typeof providers)[number]
export interface MemberPolicyProvider {
  readonly binary: string
  readonly image: string
  readonly model: string
  readonly approvalReference: string
  readonly hosts: readonly string[]
  readonly hostId?: string
  readonly appVersion?: string
}
export interface MemberSessionPolicy {
  readonly version: 1
  readonly enabled: boolean
  readonly topology: 'member-owned-local'
  readonly expiresAt: number
  readonly identity: {
    readonly uid: number
    readonly teamId: string
    readonly userId: string
    readonly accountId: string
    readonly channelId: string
    readonly generation: number
  }
  readonly privateRoot: string
  readonly workspaceDir: string
  readonly workspaceImage: string
  readonly providers: Readonly<Partial<Record<MemberProviderName, MemberPolicyProvider>>>
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): value is string =>
  typeof value === 'string' && identifier.test(value)
const path = (value: unknown): value is string =>
  typeof value === 'string' &&
  isAbsolute(value) &&
  normalize(value) === value &&
  value !== '/' &&
  !/[:,"]/.test(value) &&
  ![...value].some(c => c.charCodeAt(0) < 32)
const image = (value: unknown): value is string => typeof value === 'string' && digest.test(value)
const exact = (value: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(value).every(key => allowed.includes(key))
function identity(value: unknown): value is MemberSessionPolicy['identity'] {
  return (
    record(value) &&
    exact(value, ['uid', 'teamId', 'userId', 'accountId', 'channelId', 'generation']) &&
    Number.isSafeInteger(value['uid']) &&
    Number(value['uid']) > 0 &&
    Number.isSafeInteger(value['generation']) &&
    Number(value['generation']) >= 0 &&
    [value['teamId'], value['userId'], value['accountId'], value['channelId']].every(text)
  )
}
function provider(value: unknown, name: MemberProviderName): value is MemberPolicyProvider {
  if (
    !record(value) ||
    !exact(value, [
      'binary',
      'image',
      'model',
      'approvalReference',
      'hosts',
      'hostId',
      'appVersion',
    ])
  )
    return false
  if (
    !path(value['binary']) ||
    !image(value['image']) ||
    !text(value['model']) ||
    !text(value['approvalReference'])
  )
    return false
  if (!Array.isArray(value['hosts']) || !value['hosts'].length || !value['hosts'].every(text))
    return false
  return providerOptions(value, name)
}
function providerOptions(value: Record<string, unknown>, name: MemberProviderName) {
  return name === 'claude-code'
    ? value['hostId'] === undefined && value['appVersion'] === undefined
    : typeof value['hostId'] === 'string' &&
        /^urn:uuid:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
          value['hostId'],
        ) &&
        typeof value['appVersion'] === 'string' &&
        /^\d+\.\d+\.\d+$/.test(value['appVersion'])
}
function configured(value: unknown): value is MemberSessionPolicy['providers'] {
  return (
    record(value) &&
    Object.keys(value).length > 0 &&
    Object.entries(value).every(
      ([name, data]) =>
        providers.includes(name as MemberProviderName) &&
        provider(data, name as MemberProviderName),
    )
  )
}
function policyHeader(value: unknown): asserts value is Record<string, unknown> {
  const keys = [
    'version',
    'enabled',
    'topology',
    'expiresAt',
    'identity',
    'privateRoot',
    'workspaceDir',
    'workspaceImage',
    'providers',
  ]
  if (
    !record(value) ||
    !exact(value, keys) ||
    value['version'] !== 1 ||
    (Object.hasOwn(value, 'enabled') && typeof value['enabled'] !== 'boolean') ||
    value['topology'] !== 'member-owned-local'
  )
    throw Error('Member policy refused')
}

function policyExpiry(value: Record<string, unknown>, now: number) {
  const expiry = value['expiresAt']
  if (
    typeof expiry !== 'number' ||
    !Number.isSafeInteger(expiry) ||
    expiry <= now ||
    expiry - now > maxPolicyLifetime ||
    !identity(value['identity'])
  )
    throw Error('Member policy refused')
}

function policyPaths(value: Record<string, unknown>) {
  if (
    !path(value['privateRoot']) ||
    !path(value['workspaceDir']) ||
    !image(value['workspaceImage']) ||
    !configured(value['providers'])
  )
    throw Error('Member policy refused')
}

export function parseMemberPolicy(value: unknown, now = Date.now()): MemberSessionPolicy {
  policyHeader(value)
  policyExpiry(value, now)
  policyPaths(value)
  return { ...value, enabled: value['enabled'] === true } as unknown as MemberSessionPolicy
}

async function trustedDirectory(directory: string) {
  for (let current = directory; ; current = dirname(current)) {
    const stat = await lstat(current)
    if (
      !stat.isDirectory() ||
      stat.uid !== 0 ||
      stat.mode & 0o022 ||
      (await realpath(current)) !== current
    )
      throw Error('Member policy refused')
    if (current === '/') return
  }
}
async function readPolicyFile(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.uid !== 0 || info.mode & 0o022 || info.size > 65536)
      throw Error('Member policy refused')
    const raw = await handle.readFile({ encoding: 'utf8' })
    const after = await handle.stat()
    const named = await lstat(file)
    if (
      raw.length > 65536 ||
      after.mtimeMs !== info.mtimeMs ||
      after.size !== info.size ||
      named.dev !== info.dev ||
      named.ino !== info.ino
    )
      throw Error('Member policy refused')
    return raw
  } finally {
    await handle.close()
  }
}
export async function readTrustedPolicyFile(file: string) {
  if (!path(file)) throw Error('Member policy refused')
  await trustedDirectory(dirname(file))
  return readPolicyFile(file)
}
/** Root-installed short-lived policy only. Never trust a member-editable JSON file or ENV setting. */
export async function readMemberPolicy(file: string) {
  if (!path(file) || !file.startsWith('/etc/footag/')) throw Error('Member policy refused')
  const raw = await readTrustedPolicyFile(file)
  return {
    policy: parseMemberPolicy(JSON.parse(raw)),
    hash: createHash('sha256').update(raw).digest('hex'),
  }
}
/** The trusted provisioner exports just one already-linked identity, never the underlying DB or credentials. */
export function policyMemberStores(
  policy: MemberSessionPolicy,
  current: () => Promise<boolean>,
): PersonalMemberStores {
  const { identity: member } = policy
  const enabled = () => policy.enabled && current()
  return {
    allowlist: {
      isAllowed: async (channelId, userId) =>
        (await enabled()) && channelId === member.channelId && userId === member.userId,
    },
    identityLinks: {
      findByChatUser: async user => ({
        generation: member.generation,
        ...((await enabled()) &&
          user.teamId === member.teamId &&
          user.userId === member.userId && { account: { id: member.accountId, email: '' } }),
      }),
      findByAccount: async (teamId, id) =>
        (await enabled()) && teamId === member.teamId && id === member.accountId
          ? { teamId, userId: member.userId }
          : undefined,
    },
  }
}
