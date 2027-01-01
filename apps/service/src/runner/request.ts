import { isPatchName, type PluginSkill, type SandboxSnapshot } from '@learnn/execution'
import type { ConversationRun, SkillRunInvocation } from '@learnn/session'
import { decodePersonalRequest, type PersonalRequest } from './personal-request.js'
import { networkSchema } from '@learnn/shared'

/**
 * A docker-pi run, of a skill or a conversation, handed from the worker to the EC2 runner. Serializable: live callbacks
 * (`proposeMemory`, `consumeInput`) never cross the queue; the input is already claimed.
 * No secret travels in it.
 */
interface RequestBase {
  /** Unique per run; the claim key, so a queue redelivery runs once. */
  readonly id: string
  readonly teamId?: string
  readonly threadTs: string
  /** The environment it was asked with; absent ⇒ the runner's configured model. */
  readonly snapshot?: SandboxSnapshot | undefined
}

export interface SkillRequest extends RequestBase {
  readonly invocation: Omit<SkillRunInvocation, 'proposeMemory' | 'consumeInput' | 'start'>
  readonly conversation?: never
}

export interface ConversationRequest extends RequestBase {
  readonly conversation: {
    channelId: string
    repo: string
    prompt: string
    patch?: ConversationRun['patch']
    /** What a new sandbox is told of the thread. */
    context?: string
    before?: ConversationRun['before']
    userId?: string
    /** The channel's plugin skills; those of a skill request are in its invocation. */
    plugins?: readonly PluginSkill[] | undefined
  }
  readonly invocation?: never
}

export interface BuildRequest {
  readonly id: string
  readonly build: 'claude-code'
}

export type ThreadRequest = SkillRequest | ConversationRequest
export type RunRequest = ThreadRequest | BuildRequest | PersonalRequest

export const encodeRequest = (request: RunRequest): string => JSON.stringify(request)

const areText = (...values: unknown[]) => values.every(value => typeof value === 'string')

const validCutoff = (before: ConversationRun['before']) =>
  before === undefined || areText(before?.eventId, before?.eventTs)

const validPatch = ({ patch, userId }: ConversationRequest['conversation'], teamId?: string) =>
  patch === undefined ||
  (areText(patch?.name, patch?.baseCommit, userId, teamId) &&
    isPatchName(patch.name) &&
    /^[0-9a-f]{40}$/.test(patch.baseCommit) &&
    Object.keys(patch).length === 2)

export function decodeRequest(body: string): RunRequest {
  const value = JSON.parse(body) as RunRequest | null
  if (!value || typeof value !== 'object') throw new Error('Invalid run request')
  if ('personal' in value) return decodePersonalRequest(value)
  if ('build' in value) {
    const { id, build } = value
    if (
      build === 'claude-code' &&
      typeof id === 'string' &&
      id.trim() &&
      Object.keys(value).length === 2
    )
      return { id, build }
    throw new Error('Invalid run request')
  }
  return decodeThread(value)
}

function decodeThread(value: ThreadRequest): ThreadRequest {
  const { invocation: skill, conversation: talk } = value
  const work = skill
    ? areText(skill.channelId, skill.repo, skill.skill, skill.input)
    : talk &&
      areText(talk.channelId, talk.repo, talk.prompt, talk.context ?? '') &&
      validCutoff(talk.before) &&
      validPatch(talk, value.teamId)
  // Lost rules would give the run another network.
  const network = networkSchema.optional().safeParse(value.snapshot?.network)
  if (!work || !network.success || !areText(value.id, value.threadTs))
    throw new Error('Invalid run request')
  return value
}
