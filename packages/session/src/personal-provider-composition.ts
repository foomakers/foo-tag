import { openDeployedPersonalRun, type PersonalProviderDeployment } from '@learnn/execution'
import type { PersonalMemberStores } from '@learnn/collaboration'
import { bindPersonalProviderDriver } from './personal-provider-driver.js'
import {
  PersonalSubscriptionSessions,
  type PersonalSubscriptionDriver,
  type PersonalSubscriptionScope,
} from './personal-subscription.js'

/** Default production composition is explicitly unavailable; no environment toggles or paid fallback. */
export function composePersonalSubscriptions(
  stores: PersonalMemberStores,
  deployment?: PersonalProviderDeployment,
) {
  const drivers: Partial<
    Record<PersonalSubscriptionScope['provider'], PersonalSubscriptionDriver>
  > = {}
  if (deployment) {
    for (const provider of ['claude-code', 'codex'] as const) {
      if (deployment.approvedProviders.includes(provider))
        drivers[provider] = bindPersonalProviderDriver(provider, (owner, signal) =>
          openDeployedPersonalRun(deployment, owner, signal),
        )
    }
  }
  return new PersonalSubscriptionSessions(stores, Object.freeze(drivers))
}
