import type { SkillRunInvocation } from '@learnn/session'

/**
 * A docker-pi skill run handed from the worker to the EC2 runner. Serializable: live callbacks
 * (`proposeMemory`, `consumeInput`) never cross the queue; the input is already claimed.
 * No secret travels in it.
 */
export interface RunRequest {
  /** Unique per run; the claim key, so a queue redelivery runs once. */
  readonly id: string
  readonly teamId?: string
  readonly threadTs: string
  readonly invocation: Omit<SkillRunInvocation, 'proposeMemory' | 'consumeInput'>
}

export const encodeRequest = (request: RunRequest): string => JSON.stringify(request)

export function decodeRequest(body: string): RunRequest {
  const value = JSON.parse(body) as Partial<RunRequest> | null
  const inv = value?.invocation
  if (
    typeof value?.id !== 'string' ||
    typeof value.threadTs !== 'string' ||
    typeof inv?.channelId !== 'string' ||
    typeof inv.repo !== 'string' ||
    typeof inv.skill !== 'string' ||
    typeof inv.input !== 'string'
  )
    throw new Error('Invalid run request')
  return value as RunRequest
}
