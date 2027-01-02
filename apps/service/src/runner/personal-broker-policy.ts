import {
  codexHostId,
  type CodexRegistration,
  type LocalMemberIdentity,
  type SharedChannelWorkspace,
} from '@learnn/execution'
import { isAbsolute, normalize } from 'node:path'

type Json = Record<string, unknown>
interface ClaudePolicy {
  readonly binary: string
  readonly model: string
  readonly approvalReference: string
  readonly hosts: readonly string[]
  readonly members: readonly LocalMemberIdentity[]
}
interface CodexMember extends LocalMemberIdentity {
  readonly registration: CodexRegistration
}
interface CodexPolicy {
  readonly flow: 'siwc-open-source-vm'
  readonly binary: string
  readonly model: string
  readonly approvalReference: string
  readonly hostId: string
  readonly appVersion: string
  readonly members: readonly CodexMember[]
}
interface BrokerPolicy {
  readonly version: 1
  readonly enabled: boolean
  readonly privateRoot: string
  readonly channelStateRoot: string
  readonly nativeImage: string
  readonly channels: readonly SharedChannelWorkspace[]
  readonly claude?: ClaudePolicy
  readonly codex?: CodexPolicy
}
const refused = () => Error('Personal broker policy refused')
const record = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const exact = (value: Json, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const text = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 256 &&
  ![...value].some(char => char.charCodeAt(0) < 33)
const path = (value: unknown): value is string =>
  text(value) &&
  isAbsolute(value) &&
  value !== '/' &&
  normalize(value) === value &&
  !/[:,"]/.test(value)
const image = (value: unknown): value is string =>
  typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)

function channel(value: unknown): value is SharedChannelWorkspace {
  return (
    record(value) &&
    exact(value, ['teamId', 'channelId', 'repo', 'workspaceDir', 'workspaceImage']) &&
    [value['teamId'], value['channelId'], value['repo']].every(text) &&
    path(value['workspaceDir']) &&
    image(value['workspaceImage'])
  )
}
function member(value: unknown): value is LocalMemberIdentity {
  return (
    record(value) &&
    exact(value, ['uid', 'teamId', 'userId', 'accountId']) &&
    Number.isSafeInteger(value['uid']) &&
    Number(value['uid']) > 0 &&
    Number(value['uid']) < 2 ** 32 - 1 &&
    [value['teamId'], value['userId'], value['accountId']].every(text)
  )
}
function nonempty<T>(value: unknown, valid: (entry: unknown) => entry is T): value is T[] {
  return Array.isArray(value) && value.length > 0 && value.every(valid)
}
function claude(value: unknown): value is ClaudePolicy {
  return (
    record(value) &&
    exact(value, ['binary', 'model', 'approvalReference', 'hosts', 'members']) &&
    path(value['binary']) &&
    text(value['model']) &&
    text(value['approvalReference']) &&
    nonempty(value['hosts'], text) &&
    nonempty(value['members'], member)
  )
}

function codexMember(value: unknown): value is CodexMember {
  if (!record(value)) return false
  const { registration, ...identity } = value
  return (
    member(identity) &&
    record(registration) &&
    exact(registration, ['clientId', 'accountId']) &&
    text(registration['accountId']) &&
    text(registration['clientId']) &&
    /^oaiapp_[a-z0-9_-]+$/i.test(registration['clientId'])
  )
}

function uniqueRegistrations(value: unknown): value is CodexMember[] {
  return (
    nonempty(value, codexMember) &&
    new Set(value.map(m => m.registration.accountId)).size === value.length &&
    new Set(value.map(m => m.registration.clientId)).size === value.length
  )
}

function codex(value: unknown): value is CodexPolicy {
  return (
    record(value) &&
    exact(value, [
      'flow',
      'binary',
      'model',
      'approvalReference',
      'hostId',
      'appVersion',
      'members',
    ]) &&
    value['flow'] === 'siwc-open-source-vm' &&
    path(value['binary']) &&
    [value['model'], value['approvalReference']].every(text) &&
    codexHostId(value['hostId']) &&
    text(value['appVersion']) &&
    /^\d+\.\d+\.\d+$/.test(value['appVersion']) &&
    uniqueRegistrations(value['members'])
  )
}

function enabledFlag(value: Json) {
  const enabled = Object.hasOwn(value, 'enabled') ? value['enabled'] : false
  if (typeof enabled !== 'boolean') throw refused()
  return enabled
}

function verifySharedMembers(members: readonly LocalMemberIdentity[]) {
  const uids = new Map<number, string>()
  const identities = new Map<string, number>()
  for (const { uid, teamId, userId, accountId } of members) {
    const key = JSON.stringify([teamId, userId, accountId])
    if (
      (uids.has(uid) && uids.get(uid) !== key) ||
      (identities.has(key) && identities.get(key) !== uid)
    )
      throw refused()
    uids.set(uid, key)
    identities.set(key, uid)
  }
}

function validatePolicyHeader(value: unknown): asserts value is Json {
  if (
    !record(value) ||
    !Object.keys(value).every(key =>
      [
        'version',
        'enabled',
        'privateRoot',
        'channelStateRoot',
        'nativeImage',
        'channels',
        'claude',
        'codex',
      ].includes(key),
    ) ||
    value['version'] !== 1 ||
    !path(value['privateRoot']) ||
    !path(value['channelStateRoot']) ||
    !image(value['nativeImage']) ||
    !nonempty(value['channels'], channel)
  )
    throw refused()
}

export function parsePersonalBrokerPolicy(value: unknown): BrokerPolicy {
  validatePolicyHeader(value)
  if (Object.hasOwn(value, 'claude') && !claude(value['claude'])) throw refused()
  if (Object.hasOwn(value, 'codex') && !codex(value['codex'])) throw refused()
  const result = { ...value, enabled: enabledFlag(value) } as unknown as BrokerPolicy
  verifySharedMembers([...(result.claude?.members ?? []), ...(result.codex?.members ?? [])])
  return result
}
