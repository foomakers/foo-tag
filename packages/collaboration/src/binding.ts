import type { AppConfig, ChannelBinding } from '@learnn/shared'

/** The binding for a channel: exact, case-sensitive id match; none for an unknown or empty id. */
export function findBinding(config: AppConfig, channelId: string): ChannelBinding | undefined {
  return config.channels.find(binding => binding.channelId === channelId)
}

/** Whether the channel is configured, regardless of repository binding. */
export function isKnownChannel(config: AppConfig, channelId: string): boolean {
  return findBinding(config, channelId) !== undefined
}

/** Whether the channel has a repository binding. */
export function isBoundChannel(config: AppConfig, channelId: string): boolean {
  return boundRepo(config, channelId) !== undefined
}

/** The repository bound to a channel, or undefined (fail closed). */
export function boundRepo(config: AppConfig, channelId: string): string | undefined {
  return findBinding(config, channelId)?.repo
}

/** The tracker of a channel's repository: its binding's own, else the global one. */
export function trackerOf(config: AppConfig, channelId: string): 'github' | 'linear' | undefined {
  return findBinding(config, channelId)?.tracker ?? config.tracker
}
