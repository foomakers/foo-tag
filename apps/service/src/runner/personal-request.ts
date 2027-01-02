import { createHash } from 'node:crypto'
import { verifiedPersonalMember, type PersonalMemberStores } from '@learnn/collaboration'
import { replyThreadTs, type ChannelMessage, type ThreadKey } from '@learnn/shared'
import type { PersonalSubscriptionScope } from '@learnn/session'
import type { ChannelRepositoriesReader } from '../repositories.js'

export type PersonalProvider = PersonalSubscriptionScope['provider']
export interface PersonalRequest {
  readonly id: string
  readonly teamId: string
  readonly threadTs: string
  readonly personal: {
    readonly channelId: string
    readonly userId: string
    readonly accountId: string
    readonly generation: number
    readonly grantEpoch: string
    readonly threadEpoch: string
    readonly provider: PersonalProvider
    readonly repo: string
    readonly prompt: string
    readonly until: number
  }
}
export type PersonalScope = Pick<PersonalSubscriptionScope, 'user' | 'provider'>
export interface PersonalRevocations {
  epoch(scope: PersonalScope): Promise<string>
  revoke(scope: PersonalScope): Promise<void>
  threadEpoch(thread: ThreadKey): Promise<string>
  stopThread(thread: ThreadKey): Promise<void>
}

export const providerName = (value: unknown): value is PersonalProvider =>
  value === 'claude-code' || value === 'codex'
const maxPrompt = 16_000
const pendingMs = 5 * 60_000
const bounded = (value: unknown, max = 256): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k))
export function channelKey(teamId: string, channelId: string) {
  return createHash('sha256')
    .update(JSON.stringify([teamId, channelId]))
    .digest('hex')
}
export function memberProviderKey({ user, provider }: PersonalScope) {
  return createHash('sha256')
    .update(JSON.stringify([user.teamId, user.userId, provider]))
    .digest('hex')
}
export function personalRunId({ teamId, channelId, eventId }: ChannelMessage) {
  return createHash('sha256')
    .update(JSON.stringify(['personal', teamId, channelId, eventId]))
    .digest('hex')
}
function validBody(value: unknown): value is PersonalRequest['personal'] {
  if (
    !record(value) ||
    !exact(value, [
      'channelId',
      'userId',
      'accountId',
      'generation',
      'grantEpoch',
      'threadEpoch',
      'provider',
      'repo',
      'prompt',
      'until',
    ])
  )
    return false
  return (
    [
      value['channelId'],
      value['userId'],
      value['accountId'],
      value['grantEpoch'],
      value['threadEpoch'],
      value['repo'],
    ].every(v => bounded(v)) &&
    providerName(value['provider']) &&
    bounded(value['prompt'], maxPrompt) &&
    Number.isSafeInteger(value['generation']) &&
    Number(value['generation']) >= 0 &&
    Number.isSafeInteger(value['until'])
  )
}
export function decodePersonalRequest(value: unknown): PersonalRequest {
  if (
    !record(value) ||
    !exact(value, ['id', 'teamId', 'threadTs', 'personal']) ||
    ![value['id'], value['teamId'], value['threadTs']].every(v => bounded(v)) ||
    !validBody(value['personal'])
  )
    throw Error('Invalid personal request')
  return value as unknown as PersonalRequest
}
export function scopeOf(request: PersonalRequest): PersonalSubscriptionScope {
  const { teamId, id, personal } = request
  return {
    user: { teamId, userId: personal.userId },
    accountId: personal.accountId,
    channelId: personal.channelId,
    provider: personal.provider,
    runId: id,
  }
}
export type PersonalCommand =
  | { type: 'run'; provider: PersonalProvider; prompt: string }
  | { type: 'revoke'; provider: PersonalProvider }
  | { type: 'invalid' }
/** Channel-neutral explicit control. Invalid personal commands must never fall through to paid model. */
export function parsePersonalCommand(text: string): PersonalCommand | undefined {
  const input = text.trim()
  if (!/^personal(?:\s|$)/i.test(input)) return undefined
  const [verb, name, ...rest] = input.split(/\s+/)
  void verb
  if (name === 'revoke')
    return rest.length === 1 && providerName(rest[0])
      ? { type: 'revoke', provider: rest[0] }
      : { type: 'invalid' }
  if (!providerName(name)) return { type: 'invalid' }
  const prompt = input.replace(/^personal\s+\S+\s*/i, '')
  return bounded(prompt, maxPrompt) ? { type: 'run', provider: name, prompt } : { type: 'invalid' }
}

export interface PersonalIngressDeps {
  stores: PersonalMemberStores
  repositories: ChannelRepositoriesReader
  revocations: PersonalRevocations
  /** Trusted service configuration, never the user-selected model or presence of API keys. */
  approved(provider: PersonalProvider, teamId: string, channelId: string): Promise<boolean>
  enqueue(request: PersonalRequest): Promise<boolean>
  now?: () => number
}
type Result = 'queued' | 'revoked' | 'unavailable' | 'unauthorized' | 'invalid'
async function linkedMember(stores: PersonalMemberStores, event: ChannelMessage) {
  const user = { teamId: event.teamId, userId: event.userId }
  const account = (await stores.identityLinks.findByChatUser(user)).account
  if (!account) return undefined
  const member = { user, accountId: account.id, channelId: event.channelId }
  const generation = await verifiedPersonalMember(stores, member)
  if (generation === undefined) return undefined
  return { member, generation }
}
export async function dispatchPersonal(
  deps: PersonalIngressDeps,
  event: ChannelMessage,
  command: PersonalCommand,
): Promise<Result> {
  if (command.type === 'invalid') return 'invalid'
  if (
    event.addressed === false ||
    event.retryRefusal ||
    event.repositoryNoticeOnly ||
    !event.teamId
  )
    return 'unauthorized'
  try {
    return await dispatchLinked(deps, event, command)
  } catch {
    return 'unavailable'
  }
}
async function dispatchLinked(
  deps: PersonalIngressDeps,
  event: ChannelMessage,
  command: Exclude<PersonalCommand, { type: 'invalid' }>,
): Promise<Result> {
  const thread = {
    teamId: event.teamId,
    channelId: event.channelId,
    threadTs: replyThreadTs(event),
  }
  const threadEpoch =
    command.type === 'run' ? await deps.revocations.threadEpoch(thread) : undefined
  const linked = await linkedMember(deps.stores, event)
  if (!linked) return 'unauthorized'
  if (command.type === 'revoke') {
    await deps.revocations.revoke({ ...linked.member, provider: command.provider })
    return 'revoked'
  }
  if (!threadEpoch || !(await deps.approved(command.provider, event.teamId, event.channelId)))
    return 'unavailable'
  return enqueue(deps, event, command, { ...linked, threadEpoch })
}
async function enqueue(
  deps: PersonalIngressDeps,
  event: ChannelMessage,
  command: Extract<PersonalCommand, { type: 'run' }>,
  linked: NonNullable<Awaited<ReturnType<typeof linkedMember>>> & { threadEpoch: string },
) {
  const { defaultRepo, allowed } = await deps.repositories(event.channelId)
  if (!defaultRepo || !allowed.includes(defaultRepo)) return 'unavailable'
  const grantEpoch = await deps.revocations.epoch({ ...linked.member, provider: command.provider })
  const request: PersonalRequest = {
    id: personalRunId(event),
    teamId: event.teamId,
    threadTs: replyThreadTs(event),
    personal: {
      channelId: event.channelId,
      userId: event.userId,
      accountId: linked.member.accountId,
      generation: linked.generation,
      grantEpoch,
      threadEpoch: linked.threadEpoch,
      provider: command.provider,
      repo: defaultRepo,
      prompt: command.prompt,
      until: (deps.now ?? Date.now)() + pendingMs,
    },
  }
  return (await deps.enqueue(request)) ? ('queued' as const) : ('unavailable' as const)
}

export interface PersonalAdmission {
  readonly stores: PersonalMemberStores
  readonly revocations: PersonalRevocations
  readonly repositories: ChannelRepositoriesReader
  readonly approved: (request: PersonalRequest) => Promise<boolean>
}
/** Revalidated by the trusted control plane on every private broker admission/heartbeat. */
export async function admitPersonalRequest(deps: PersonalAdmission, request: PersonalRequest) {
  try {
    const scope = scopeOf(request),
      p = request.personal
    return (
      (await deps.approved(request)) &&
      (await verifiedPersonalMember(deps.stores, scope)) === p.generation &&
      (await deps.revocations.epoch(scope)) === p.grantEpoch &&
      (await deps.revocations.threadEpoch({
        teamId: request.teamId,
        channelId: p.channelId,
        threadTs: request.threadTs,
      })) === p.threadEpoch &&
      (await deps.repositories(p.channelId)).allowed.includes(p.repo)
    )
  } catch {
    return false
  }
}
