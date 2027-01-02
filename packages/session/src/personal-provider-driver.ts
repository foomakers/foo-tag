import type { PersonalRunOwner } from '@learnn/execution'
import type {
  PersonalSubscriptionDriver,
  PersonalSubscriptionLogin,
} from './personal-subscription.js'

/** Only trusted composition may bind an approved provider opener. Session verifies the member before calling it. */
export function bindPersonalProviderDriver(
  provider: PersonalRunOwner['provider'],
  open: (
    owner: PersonalRunOwner,
    signal: AbortSignal,
  ) => Promise<PersonalSubscriptionLogin | undefined>,
): PersonalSubscriptionDriver {
  return {
    async signIn(scope, signal) {
      if (scope.provider !== provider || signal.aborted) return undefined
      return open(
        {
          teamId: scope.user.teamId,
          userId: scope.user.userId,
          accountId: scope.accountId,
          channelId: scope.channelId,
          provider,
          runId: scope.runId,
        },
        signal,
      )
    },
  }
}
