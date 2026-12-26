import {
  listEnvironments,
  saveEnvironment,
  setOrgDefault,
  type EnvironmentOutcome,
  type EnvironmentsDeps,
} from '@learnn/collaboration'
import { checkSubscription } from '@learnn/execution'
import type { ConsoleUser } from '@learnn/shared'

type Answer = [status: number, body: unknown]

function answerOf(outcome: EnvironmentOutcome): Answer {
  switch (outcome.status) {
    case 'saved':
      return [200, outcome]
    case 'org-admin-required':
      return [403, { error: 'org_admin_required' }]
    case 'unknown':
      return [404, { error: 'unknown' }]
    case 'name-taken':
      return [409, { error: 'name_taken' }]
    case 'invalid':
      return [422, { error: 'invalid_field', field: outcome.field, index: outcome.index }]
    case 'secret':
      return [422, { error: 'secret', ...outcome.refusal }]
    case 'not-allowed':
      return [422, { error: 'not_allowed', ...outcome.refusal }]
  }
}

export async function environmentsAnswer(
  deps: EnvironmentsDeps,
  actor: ConsoleUser,
): Promise<Answer> {
  return [200, await listEnvironments(deps, actor.id)]
}

/** The actor is the session's account, never taken from the body. */
export async function saveEnvironmentAnswer(
  deps: EnvironmentsDeps,
  actor: ConsoleUser,
  body: unknown,
): Promise<Answer> {
  const outcome = await saveEnvironment(deps, actor.id, body)
  if (outcome.status === 'invalid' && outcome.field === 'provider') {
    const { provider } = body as { provider?: unknown }
    if (typeof provider === 'string' && provider.trim()) {
      const check = checkSubscription(provider)
      if (!check.ok) return [422, { error: check.reason.replaceAll('-', '_'), field: 'provider' }]
    }
  }
  return answerOf(outcome)
}

export async function defaultEnvironmentAnswer(
  deps: EnvironmentsDeps,
  actor: ConsoleUser,
  body: unknown,
): Promise<Answer> {
  const { id } = (body ?? {}) as { id?: unknown }
  return answerOf(await setOrgDefault(deps, actor.id, id))
}
