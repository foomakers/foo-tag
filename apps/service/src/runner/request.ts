import type { PluginSkill, SandboxSnapshot } from '@learnn/execution'
import type { SkillRunInvocation } from '@learnn/session'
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
    userId?: string
    /** The channel's plugin skills; those of a skill request are in its invocation. */
    plugins?: readonly PluginSkill[] | undefined
  }
  readonly invocation?: never
}

export type RunRequest = SkillRequest | ConversationRequest

export const encodeRequest = (request: RunRequest): string => JSON.stringify(request)

const areText = (...values: unknown[]) => values.every(value => typeof value === 'string')

export function decodeRequest(body: string): RunRequest {
  const value = JSON.parse(body) as Partial<RunRequest> | null
  const { invocation: skill, conversation: talk, snapshot } = value ?? {}
  const work = skill
    ? areText(skill.channelId, skill.repo, skill.skill, skill.input)
    : talk && areText(talk.channelId, talk.repo, talk.prompt)
  // Lost rules would give the run another network.
  const network = networkSchema.optional().safeParse(snapshot?.network)
  if (!work || !network.success || !areText(value?.id, value?.threadTs))
    throw new Error('Invalid run request')
  return value as RunRequest
}
