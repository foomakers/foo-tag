import {
  channelDefaultsSchema,
  efforts,
  type ChannelDefaults,
  type ConfigStore,
} from '@learnn/shared'
import {
  readEnvironments,
  type EnvironmentAccess,
  type EnvironmentOption,
  type EnvironmentView,
} from './effective-environment.js'
import { can } from './roles.js'

type RoleStores = Parameters<typeof can>[0]

export interface ChannelDefaultsDeps {
  roles: RoleStores
  defaults: Pick<ConfigStore, 'getChannelDefaults' | 'putChannelDefaults' | 'listChannelDefaults'>
  /** The linked channels, with the Connectors enabled for each. */
  channels: { channelId: string; connectors?: string[] | undefined }[]
  /** The models the org allows. */
  models: string[]
  environments: EnvironmentAccess
  logger: { info(entry: object, message: string): void }
}

export interface AllowedValues {
  models: string[]
  efforts: string[]
  connectors: string[]
  environments: EnvironmentOption[]
}

export interface ChannelDefaultsRow {
  channelId: string
  defaults: Omit<ChannelDefaults, 'channelId'>
  allowed: AllowedValues
  editable: boolean
  staleModel: boolean
  /** The effective one, the org's when the channel has none. */
  environment?: EnvironmentView | undefined
}

export type SaveChannelDefaultsOutcome =
  | { status: 'saved' | 'admin-required' | 'unknown' }
  | { status: 'not-allowed'; allowed: AllowedValues }

const fields = ['model', 'effort', 'connectors', 'environmentId'] as const

function allowedFor(
  deps: ChannelDefaultsDeps,
  environments: EnvironmentOption[],
  connectors: string[] = [],
): AllowedValues {
  return { models: deps.models, efforts: [...efforts], connectors, environments }
}

const allows = (allowed: AllowedValues, item: ChannelDefaults) =>
  (item.model === undefined || allowed.models.includes(item.model)) &&
  (item.environmentId === undefined ||
    allowed.environments.some(e => e.id === item.environmentId)) &&
  (item.connectors ?? []).every(c => allowed.connectors.includes(c))

/** The role is read after the channel is known and before the write, on every save. */
export async function saveChannelDefaults(
  deps: ChannelDefaultsDeps,
  actorId: string,
  change: unknown,
): Promise<SaveChannelDefaultsOutcome> {
  const input = change && typeof change === 'object' ? (change as Record<string, unknown>) : {}
  const channel = deps.channels.find(c => c.channelId === input['channelId'])
  if (!channel) return { status: 'unknown' }
  const previous = await deps.defaults.getChannelDefaults(channel.channelId)
  if (
    !(await can(deps.roles, actorId, { action: 'channel-defaults', channelId: channel.channelId }))
  )
    return { status: 'admin-required' }
  const { options } = await readEnvironments(deps.environments)
  const allowed = allowedFor(deps, options, channel.connectors)
  const parsed = channelDefaultsSchema.safeParse(input)
  const item = parsed.success ? parsed.data : undefined
  if (!item || !allows(allowed, item)) return { status: 'not-allowed', allowed }
  const changed = fields.filter(f => JSON.stringify(item[f]) !== JSON.stringify(previous?.[f]))
  if (changed.length === 0) return { status: 'saved' }
  await deps.defaults.putChannelDefaults(item)
  deps.logger.info(
    { actor: actorId, channel: item.channelId, fields: changed },
    'channel defaults saved',
  )
  return { status: 'saved' }
}

/** Every linked channel with its stored defaults, what the actor may set, and whether they may edit. */
export async function listChannelDefaults(
  deps: ChannelDefaultsDeps,
  actorId: string,
): Promise<ChannelDefaultsRow[]> {
  const [stored, environments] = await Promise.all([
    deps.defaults.listChannelDefaults(),
    readEnvironments(deps.environments),
  ])
  return Promise.all(
    deps.channels.map(async ({ channelId, connectors = [] }) => {
      const {
        model,
        effort,
        connectors: chosen,
        environmentId,
      } = stored.find(d => d.channelId === channelId) ?? {}
      return {
        channelId,
        defaults: {
          ...(model !== undefined && { model }),
          ...(effort !== undefined && { effort }),
          ...(chosen && { connectors: chosen.filter(c => connectors.includes(c)) }),
          ...(environmentId !== undefined && { environmentId }),
        },
        allowed: allowedFor(deps, environments.options, connectors),
        editable: await can(deps.roles, actorId, { action: 'channel-defaults', channelId }),
        /** The stored model is no longer one the org allows. */
        staleModel: model !== undefined && !deps.models.includes(model),
        environment: environments.effective({}, { environmentId }),
      }
    }),
  )
}
