import {
  can,
  connectChat,
  readSetupState,
  type ConnectChatDeps,
  type ConnectChatOutcome,
  type RolesStores,
  type SetupDeps,
} from '@learnn/collaboration'
import type { AppConfig, ConsoleUser, Logger, SecretStore, StoragePorts } from '@learnn/shared'
import { checkSlackToken, isSigningSecret, slackManifestUrl } from '@learnn/slack'
import { environmentProviders } from '../provider-access.js'

/** Guided setup (#174): the Slack step; the provider step is the providers page's API. */
export interface GuidedSetupDeps {
  state: SetupDeps
  chat: ConnectChatDeps
  manifestUrl: string
}

export const SETUP_ROUTES = ['GET /api/setup', 'POST /api/setup/slack'] as const
export type SetupRoute = (typeof SETUP_ROUTES)[number]

export const isSetupRoute = (name: string): name is SetupRoute => SETUP_ROUTES.some(r => r === name)

type Answer = [status: number, body: unknown]

/** Without the ingress address there is no manifest to give: setup is off. */
export function setupDeps(
  { config, ports, env }: { config: AppConfig; ports: StoragePorts; env: Record<string, unknown> },
  secrets: SecretStore,
  { logger, fetch }: { logger: Logger; fetch: typeof globalThis.fetch },
): GuidedSetupDeps | undefined {
  const ingressUrl = env['INGRESS_URL']
  if (typeof ingressUrl !== 'string' || !ingressUrl) return undefined
  return {
    state: {
      config: ports.config,
      environment: {
        slack: config.slack,
        telegram: Boolean(config.telegram),
        providers: environmentProviders(config),
      },
    },
    chat: {
      config: ports.config,
      secrets,
      checkToken: token => checkSlackToken(token, fetch),
      isSigningSecret,
      logger,
    },
    manifestUrl: slackManifestUrl(ingressUrl),
  }
}

function connected(outcome: ConnectChatOutcome): Answer {
  if (outcome.status === 'saved') return [200, outcome]
  if (outcome.status === 'invalid') return [400, { error: 'invalid', field: outcome.field }]
  const { status, ...details } = outcome
  return [422, { error: status.replaceAll('-', '_'), ...details }]
}

/** Org admins only, whatever the route; `body` is checked by the package. */
export async function setupAnswer(
  roles: RolesStores,
  deps: GuidedSetupDeps | undefined,
  user: ConsoleUser,
  { route, body }: { route: SetupRoute; body: unknown },
): Promise<Answer> {
  if (!(await can(roles, user.id, { action: 'keys' })))
    return [403, { error: 'org_admin_required' }]
  if (!deps) return [503, { error: 'unavailable' }]
  if (route === 'POST /api/setup/slack')
    return connected(await connectChat(deps.chat, user.id, body))
  return [200, { ...(await readSetupState(deps.state)), manifestUrl: deps.manifestUrl }]
}
