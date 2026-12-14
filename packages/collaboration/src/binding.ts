import type { AppConfig, ChannelBinding } from '@learnn/shared'

/** The binding for a channel: exact, case-sensitive id match; none for an unknown or empty id. */
export function findBinding(config: AppConfig, channelId: string): ChannelBinding | undefined {
  return config.channels.find(binding => binding.channelId === channelId)
}

/** The bot acts only in channels bound to a repository (config-driven). */
export function isBoundChannel(config: AppConfig, channelId: string): boolean {
  return findBinding(config, channelId) !== undefined
}

/** The repository bound to a channel, or undefined (fail closed). */
export function boundRepo(config: AppConfig, channelId: string): string | undefined {
  return findBinding(config, channelId)?.repo
}
