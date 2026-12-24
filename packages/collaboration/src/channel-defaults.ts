import {
  channelDefaultsSchema,
  efforts,
  type ChannelDefaults,
  type ConfigStore,
} from '@learnn/shared'
import { can } from './roles.js'

type RoleStores = Parameters<typeof can>[0]

export interface ChannelDefaultsDeps {
  roles: RoleStores
  defaults: Pick<ConfigStore, 'getChannelDefaults' | 'putChannelDefaults' | 'listChannelDefaults'>
  /** The linked channels, with the Connectors enabled for each. */
  channels: { channelId: string; connectors?: string[] | undefined }[]
  /** The models the org allows. */
  models: string[]
  logger: { info(entry: object, message: string): void }
}

export interface AllowedValues {
  models: string[]
  efforts: string[]
  connectors: string[]
}

export interface ChannelDefaultsRow {
  channelId: string
  defaults: Omit<ChannelDefaults, 'channelId'>
  allowed: AllowedValues
  editable: boolean
  staleModel: boolean
}

export type SaveChannelDefaultsOutcome =
  | { status: 'saved' | 'admin-required' | 'unknown' }
  | { status: 'not-allowed'; allowed: AllowedValues }

const fields = ['model', 'effort', 'connectors'] as const

function allowedFor(deps: ChannelDefaultsDeps, connectors: string[] = []): AllowedValues {
  return { models: deps.models, efforts: [...efforts], connectors }
}

const allows = (allowed: AllowedValues, item: ChannelDefaults) =>
  (item.model === undefined || allowed.models.includes(item.model)) &&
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
  const allowed = allowedFor(deps, channel.connectors)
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
  const stored = await deps.defaults.listChannelDefaults()
  return Promise.all(
    deps.channels.map(async ({ channelId, connectors = [] }) => {
      const {
        model,
        effort,
        connectors: chosen,
      } = stored.find(d => d.channelId === channelId) ?? {}
      return {
        channelId,
        defaults: {
          ...(model !== undefined && { model }),
          ...(effort !== undefined && { effort }),
          ...(chosen && { connectors: chosen.filter(c => connectors.includes(c)) }),
        },
        allowed: allowedFor(deps, connectors),
        editable: await can(deps.roles, actorId, { action: 'channel-defaults', channelId }),
        /** The stored model is no longer one the org allows. */
        staleModel: model !== undefined && !deps.models.includes(model),
      }
    }),
  )
}
