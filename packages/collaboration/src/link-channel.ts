import type {
  ChannelLookup,
  ChannelLookupResult,
  ConfigStore,
  WorkspaceIdentity,
} from '@learnn/shared'
import { can, type RolesStores } from './roles.js'

export type ChatClient = WorkspaceIdentity['client']

export interface LinkChannelDeps {
  roles: RolesStores
  bindings: Pick<ConfigStore, 'getBinding' | 'addBinding'>
  /** One per client the service runs. */
  lookups: Partial<Record<ChatClient, ChannelLookup>>
  logger: { info(entry: object, message: string): void }
}

export interface ChannelRef {
  client: ChatClient
  channelId: string
}

type LinkRefusal =
  | Exclude<ChannelLookupResult, { status: 'found' }>
  | { status: 'org-admin-required' | 'already-linked' }
export type ChannelLookUpOutcome = ChannelLookupResult | LinkRefusal
export type ChannelLinkOutcome = { status: 'linked'; name: string } | LinkRefusal

/** What linking would find: the channel's name, or why it is refused. Writes nothing. */
export async function lookUpChannel(
  { roles, bindings, lookups }: LinkChannelDeps,
  actorId: string,
  { client, channelId }: ChannelRef,
): Promise<ChannelLookUpOutcome> {
  if (!(await can(roles, actorId, { action: 'link' }))) return { status: 'org-admin-required' }
  if (await bindings.getBinding(channelId)) return { status: 'already-linked' }
  return (await lookups[client]?.(channelId)) ?? { status: 'unreachable' }
}

/** Stores the binding of a channel the bot is in: no repository, nobody allowed yet. */
export async function linkChannel(
  deps: LinkChannelDeps,
  actorId: string,
  channel: ChannelRef,
): Promise<ChannelLinkOutcome> {
  const looked = await lookUpChannel(deps, actorId, channel)
  if (looked.status !== 'found') return looked
  // The lookup takes seconds: the role is read again right before the write.
  if (!(await can(deps.roles, actorId, { action: 'link' }))) return { status: 'org-admin-required' }
  const { channelId } = channel
  const { name } = looked
  if (!(await deps.bindings.addBinding({ channelId, name, allowlist: [], admins: [] })))
    return { status: 'already-linked' }
  deps.logger.info(
    { actor: actorId, channel: channelId, action: 'link', target: channelId },
    'channel linked',
  )
  return { status: 'linked', name }
}
