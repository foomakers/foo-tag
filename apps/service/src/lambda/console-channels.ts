import {
  listChannelDefaults,
  saveChannelDefaults,
  type ChannelDefaultsDeps,
} from '@learnn/collaboration'
import { enabledConnectors } from '@learnn/connectors'
import {
  allowedModels,
  isTelegramChat,
  type AppConfig,
  type ConfigStore,
  type ConsoleUser,
} from '@learnn/shared'
import { currentProviders } from '../provider-access.js'

/** The allowed models, and the configured channels with the Connectors enabled for each. */
export type Offered = Pick<ChannelDefaultsDeps, 'models' | 'channels'>

/** What the settings in force offer: saved in the console, else the environment's. */
export function offeredNow(store: ConfigStore, config: AppConfig): () => Promise<Offered> {
  const access = currentProviders(store, config)
  return async () => {
    const [{ settings, isOn }, connectors] = await Promise.all([access(), store.listConnectors()])
    return {
      models: allowedModels(settings, isOn),
      channels: config.channels.map(({ channelId, connectors: bound }) => ({
        channelId,
        connectors: enabledConnectors(connectors, { channelId, connectors: bound }).map(d => d.id),
      })),
    }
  }
}

type Answer = [status: number, body: unknown]

export async function channelsAnswer(
  deps: ChannelDefaultsDeps,
  actor: ConsoleUser,
): Promise<Answer> {
  const rows = await listChannelDefaults(deps, actor.id)
  return [
    200,
    {
      channels: rows.map(row => ({
        ...row,
        platform: isTelegramChat(row.channelId) ? 'Telegram' : 'Slack',
      })),
    },
  ]
}

/** The actor is the session's account, never taken from the body. */
export async function saveChannelAnswer(
  deps: ChannelDefaultsDeps,
  actor: ConsoleUser,
  body: unknown,
): Promise<Answer> {
  const outcome = await saveChannelDefaults(deps, actor.id, body)
  switch (outcome.status) {
    case 'saved':
      return [200, { status: 'saved' }]
    case 'admin-required':
      return [403, { error: 'channel_admin_required' }]
    case 'not-allowed':
      return [422, { error: 'not_allowed', allowed: outcome.allowed }]
    case 'unknown':
      return [404, { error: 'unknown' }]
  }
}
