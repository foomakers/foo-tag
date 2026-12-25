import {
  can,
  changeChannelAccess,
  channelAccess,
  linkChannel,
  listChannelDefaults,
  lookUpChannel,
  saveChannelDefaults,
  type ChannelAccessOutcome,
  type ChannelDefaultsDeps,
  type RepositoryProblem,
  type ChannelLinkOutcome,
  type ChannelLookUpOutcome,
  type ChannelRef,
  type LinkChannelDeps,
} from '@learnn/collaboration'
import { enabledConnectors } from '@learnn/connectors'
import {
  allowedModels,
  isTelegramChat,
  type AppConfig,
  type ConfigStore,
  type ConsoleUser,
  type SecretStore,
} from '@learnn/shared'
import { slackChannelLookup } from '@learnn/slack'
import { telegramChannelLookup } from '@learnn/telegram'
import { currentProviders } from '../provider-access.js'
import { linkedChannels } from '../repositories.js'
import { currentSlack } from '../slack-access.js'

/** The allowed models, and the linked channels with their legacy repository and the Connectors enabled for each. */
export interface Offered extends Pick<ChannelDefaultsDeps, 'models'> {
  channels: (ChannelDefaultsDeps['channels'][number] & { name?: string | undefined })[]
}

/** What the settings in force offer: saved in the console, else the environment's. */
export function offeredNow(store: ConfigStore, config: AppConfig): () => Promise<Offered> {
  const access = currentProviders(store, config)
  return async () => {
    const [{ settings, isOn }, connectors, channels] = await Promise.all([
      access(),
      store.listConnectors(),
      linkedChannels(config, store),
    ])
    return {
      models: allowedModels(settings, isOn),
      channels: channels.map(({ channelId, name, repo, connectors: bound }) => ({
        channelId,
        name,
        repo,
        connectors: enabledConnectors(connectors, { channelId, connectors: bound }).map(d => d.id),
      })),
    }
  }
}

/** The clients the service runs. The Slack token is read at each lookup: a save applies at once. */
export function channelLookups(
  config: AppConfig,
  store: ConfigStore,
  secrets: Pick<SecretStore, 'get'> | undefined,
  slackLookup = slackChannelLookup,
): () => Promise<LinkChannelDeps['lookups']> {
  const { telegram } = config
  const slack: LinkChannelDeps['lookups']['slack'] = async channelId => {
    const source = { store, config, secrets, secret: 'botToken' as const }
    const access = await currentSlack(source)().catch(() => undefined)
    return access ? slackLookup(access.value)(channelId) : { status: 'unreachable' }
  }
  return async () => {
    const connected = config.slack || (secrets && (await store.getWorkspace('slack'))?.access)
    return {
      ...(connected && { slack }),
      ...(telegram && { telegram: telegramChannelLookup(telegram) }),
    }
  }
}

export interface ChannelsDeps extends Omit<LinkChannelDeps, 'lookups'> {
  /** Read only where needed: it asks the store for the Slack connection. */
  lookups: () => Promise<LinkChannelDeps['lookups']>
  defaults: ChannelDefaultsDeps['defaults']
  environments: ChannelDefaultsDeps['environments']
  offered: () => Promise<Offered>
  access?: ChannelDefaultsDeps['access']
}

export const CHANNEL_ROUTES = [
  'GET /api/channels',
  'PUT /api/channels',
  'POST /api/channels/lookup',
  'POST /api/channels/link',
  'PUT /api/channels/access',
] as const
export type ChannelRoute = (typeof CHANNEL_ROUTES)[number]

export const isChannelRoute = (name: string): name is ChannelRoute =>
  CHANNEL_ROUTES.some(r => r === name)

type Answer = [status: number, body: unknown]

/** The repository the service cannot reach, with what the page needs to word the fix. */
export function repositoryRefused(refused: { repo: string } & RepositoryProblem): Answer {
  const { repo, problem } = refused
  const fix = refused.problem === 'app-missing' && {
    cause: refused.cause,
    installUrl: refused.installUrl,
  }
  return [422, { error: 'repository_refused', repo, problem, ...fix }]
}

/** `linkable`: the clients the actor may link a channel of. */
async function listAnswer(deps: ChannelsDeps, actor: ConsoleUser): Promise<Answer> {
  const { roles, defaults, environments, logger, lookups } = deps
  const offered = await deps.offered()
  const [rows, access, mayLink] = await Promise.all([
    listChannelDefaults({ roles, defaults, environments, logger, ...offered }, actor.id),
    channelAccess(
      roles,
      offered.channels.map(c => c.channelId),
    ),
    can(roles, actor.id, { action: 'link' }),
  ])
  return [
    200,
    {
      channels: rows.map(row => ({
        ...row,
        name: offered.channels.find(c => c.channelId === row.channelId)?.name,
        platform: isTelegramChat(row.channelId) ? 'Telegram' : 'Slack',
        ...access.get(row.channelId),
      })),
      linkable: mayLink ? Object.keys(await lookups()) : [],
    },
  ]
}

async function saveAnswer(
  { roles, defaults, environments, logger, offered, access }: ChannelsDeps,
  actor: ConsoleUser,
  body: unknown,
): Promise<Answer> {
  const outcome = await saveChannelDefaults(
    { roles, defaults, environments, logger, access, ...(await offered()) },
    actor.id,
    body,
  )
  switch (outcome.status) {
    case 'saved':
      return [200, { status: 'saved' }]
    case 'admin-required':
      return [403, { error: 'channel_admin_required' }]
    case 'not-allowed':
      return [422, { error: 'not_allowed', allowed: outcome.allowed }]
    case 'invalid-repository':
      return [422, { error: 'invalid_repository', repo: outcome.repo }]
    case 'repository-refused':
      return repositoryRefused(outcome)
    case 'unknown':
      return [404, { error: 'unknown' }]
  }
}

function channelOf(body: unknown): ChannelRef | undefined {
  const { client, channelId } = (body ?? {}) as Record<string, unknown>
  if ((client !== 'slack' && client !== 'telegram') || typeof channelId !== 'string')
    return undefined
  return { client, channelId }
}

function linkAnswer(outcome: ChannelLookUpOutcome | ChannelLinkOutcome): Answer {
  switch (outcome.status) {
    case 'found':
      return [200, { name: outcome.name }]
    case 'linked':
      return [200, outcome]
    case 'org-admin-required':
      return [403, { error: 'org_admin_required' }]
    case 'unknown':
      return [404, { error: 'unknown_channel' }]
    case 'already-linked':
      return [409, { error: 'already_linked' }]
    case 'missing-scope':
      return [422, { error: 'missing_scope', scope: outcome.scope }]
    default:
      return [422, { error: outcome.status.replace('-', '_') }]
  }
}

const ACCESS_ANSWERS: Record<ChannelAccessOutcome, Answer> = {
  applied: [200, { status: 'applied' }],
  'admin-required': [403, { error: 'channel_admin_required' }],
  unknown: [404, { error: 'unknown' }],
  'invalid-user': [422, { error: 'invalid_user' }],
  'invalid-change': [422, { error: 'invalid_change' }],
}

/** The actor is the session's account, never taken from the body. */
export async function channelsAnswer(
  deps: ChannelsDeps,
  actor: ConsoleUser,
  { route, body }: { route: ChannelRoute; body: unknown },
): Promise<Answer> {
  if (route === 'GET /api/channels') return listAnswer(deps, actor)
  if (route === 'PUT /api/channels') return saveAnswer(deps, actor, body)
  if (route === 'PUT /api/channels/access')
    return ACCESS_ANSWERS[await changeChannelAccess(deps, actor.id, body)]
  const channel = channelOf(body)
  if (!channel) return linkAnswer({ status: 'bad-id' })
  const use = route === 'POST /api/channels/lookup' ? lookUpChannel : linkChannel
  const lookups = await deps.lookups()
  return linkAnswer(await use({ ...deps, lookups }, actor.id, channel))
}
