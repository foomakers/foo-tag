import { can, type RolesStores } from '@learnn/collaboration'
import {
  listConnectors,
  removeGitHubApp,
  saveConnector,
  saveGitHubApp,
  viewGitHubApp,
  type ConnectorAdminDeps,
  type ConnectorSaveOutcome,
  type GitHubAppAdminDeps,
  type GitHubAppSaveOutcome,
} from '@learnn/connectors'
import { checkOpenCodeGoKey, subscriptionIds } from '@learnn/execution'
import {
  checkProviderKey,
  listProviders,
  saveProvider,
  saveSubscription,
  viewSubscription,
  type ProviderAdminDeps,
  type ProviderSaveOutcome,
  type SubscriptionAdminDeps,
  type SubscriptionSaveOutcome,
} from '@learnn/session'
import type { AppConfig, ConsoleUser, Logger, SecretStore, StoragePorts } from '@learnn/shared'
import { environmentProviders } from '../provider-access.js'

/** Provider AI and Connectors pages (#157), GitHub App (#177). */
export interface SettingsDeps {
  providers: ProviderAdminDeps
  subscription?: SubscriptionAdminDeps
  connectors: ConnectorAdminDeps
  githubApp: GitHubAppAdminDeps
}

export const SETTINGS_ROUTES = [
  'GET /api/providers',
  'POST /api/providers',
  'POST /api/subscriptions',
  'GET /api/connectors',
  'POST /api/connectors',
  'GET /api/github-app',
  'POST /api/github-app',
  'DELETE /api/github-app',
] as const
export type SettingsRoute = (typeof SETTINGS_ROUTES)[number]

export const isSettingsRoute = (name: string): name is SettingsRoute =>
  SETTINGS_ROUTES.some(r => r === name)

type Answer = [status: number, body: unknown]

/** Built per request: a channel linked meanwhile can be given Connectors. */
export async function settingsDeps(
  { config, ports, env }: { config: AppConfig; ports: StoragePorts; env: Record<string, unknown> },
  secrets: SecretStore,
  logger: Logger,
  openCodeGoTransport?: typeof fetch,
): Promise<SettingsDeps> {
  const shared = { config: ports.config, secrets, logger }
  return {
    providers: {
      ...shared,
      caps: ports.session,
      environment: environmentProviders(config),
      checkKey: checkProviderKey,
    },
    ...(openCodeGoTransport && {
      subscription: {
        ...shared,
        checkKey: key => checkOpenCodeGoKey(key, openCodeGoTransport),
      },
    }),
    connectors: {
      ...shared,
      state: ports.connectors.state,
      environment: {
        channels: await ports.config.listBindings(),
        hasKey: ref => Boolean(env[ref]),
      },
    },
    githubApp: { ...shared, environment: config.github.app },
  }
}

function saved(
  outcome:
    | ProviderSaveOutcome
    | SubscriptionSaveOutcome
    | ConnectorSaveOutcome
    | GitHubAppSaveOutcome,
): Answer {
  if (outcome.status === 'saved') return [200, outcome]
  if (outcome.status === 'invalid') return [400, { error: 'invalid', field: outcome.field }]
  if (outcome.status === 'unavailable') return [503, { error: 'unavailable' }]
  return [422, { error: outcome.status.replaceAll('-', '_') }]
}

/** Org admins only, whatever the route; `body` is read by the packages, which check every field. */
export async function settingsAnswer(
  roles: RolesStores,
  deps: SettingsDeps | undefined,
  user: ConsoleUser,
  { route, body }: { route: SettingsRoute; body: unknown },
): Promise<Answer> {
  if (!(await can(roles, user.id, { action: 'keys' })))
    return [403, { error: 'org_admin_required' }]
  if (route === 'POST /api/subscriptions') {
    // A key store error may quote the submitted credential. Keep it out of the request log.
    const result = await saveSubscription(deps?.subscription, user.id, body).catch(() => ({
      status: 'unavailable' as const,
    }))
    return saved(result)
  }
  if (!deps) return [503, { error: 'unavailable' }]
  return configuredAnswer(deps, user.id, route, body)
}

async function configuredAnswer(
  { providers, connectors, githubApp, subscription }: SettingsDeps,
  actor: string,
  route: Exclude<SettingsRoute, 'POST /api/subscriptions'>,
  body: unknown,
): Promise<Answer> {
  switch (route) {
    case 'GET /api/providers':
      return [
        200,
        {
          ...(await listProviders(providers)),
          subscriptions: subscriptionIds,
          ...(subscription && { subscription: await viewSubscription(subscription) }),
        },
      ]
    case 'POST /api/providers':
      return saved(await saveProvider(providers, actor, body))
    case 'GET /api/connectors': {
      const channels = connectors.environment.channels.map(c => c.channelId)
      return [200, { connectors: await listConnectors(connectors), channels }]
    }
    case 'POST /api/connectors':
      return saved(await saveConnector(connectors, actor, body))
    case 'GET /api/github-app':
      return [200, await viewGitHubApp(githubApp)]
    case 'POST /api/github-app':
      return saved(await saveGitHubApp(githubApp, actor, body))
    case 'DELETE /api/github-app':
      return [200, await removeGitHubApp(githubApp, actor)]
  }
}
