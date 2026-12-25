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
import {
  checkProviderKey,
  listProviders,
  saveProvider,
  type ProviderAdminDeps,
  type ProviderSaveOutcome,
} from '@learnn/session'
import type { AppConfig, ConsoleUser, Logger, SecretStore, StoragePorts } from '@learnn/shared'
import { environmentProviders } from '../provider-access.js'

/** Provider AI and Connectors pages (#157), GitHub App (#177). */
export interface SettingsDeps {
  providers: ProviderAdminDeps
  connectors: ConnectorAdminDeps
  githubApp: GitHubAppAdminDeps
}

export const SETTINGS_ROUTES = [
  'GET /api/providers',
  'POST /api/providers',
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

/** Providers used through a subscription inside an environment: listed here, managed by #170. */
const SUBSCRIPTIONS = ['opencode-go']

/** Built per request: a channel linked meanwhile can be given Connectors. */
export async function settingsDeps(
  { config, ports, env }: { config: AppConfig; ports: StoragePorts; env: Record<string, unknown> },
  secrets: SecretStore,
  logger: Logger,
): Promise<SettingsDeps> {
  const shared = { config: ports.config, secrets, logger }
  return {
    providers: {
      ...shared,
      caps: ports.session,
      environment: environmentProviders(config),
      checkKey: checkProviderKey,
    },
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

function saved(outcome: ProviderSaveOutcome | ConnectorSaveOutcome | GitHubAppSaveOutcome): Answer {
  if (outcome.status === 'saved') return [200, outcome]
  if (outcome.status === 'invalid') return [400, { error: 'invalid', field: outcome.field }]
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
  if (!deps) return [503, { error: 'unavailable' }]
  const { providers, connectors, githubApp } = deps
  switch (route) {
    case 'GET /api/providers':
      return [200, { ...(await listProviders(providers)), subscriptions: SUBSCRIPTIONS }]
    case 'POST /api/providers':
      return saved(await saveProvider(providers, user.id, body))
    case 'GET /api/connectors': {
      const channels = connectors.environment.channels.map(c => c.channelId)
      return [200, { connectors: await listConnectors(connectors), channels }]
    }
    case 'POST /api/connectors':
      return saved(await saveConnector(connectors, user.id, body))
    case 'GET /api/github-app':
      return [200, await viewGitHubApp(githubApp)]
    case 'POST /api/github-app':
      return saved(await saveGitHubApp(githubApp, user.id, body))
    case 'DELETE /api/github-app':
      return [200, await removeGitHubApp(githubApp, user.id)]
  }
}
