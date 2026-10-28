import type { AppConfig } from '@learnn/shared'

/** The bot acts only in the channel bound to its repository (config-driven). */
export function isBoundChannel(config: AppConfig, channelId: string): boolean {
  return channelId === config.channel.channelId
}

/** The repository bound to the configured channel. */
export function boundRepo(config: AppConfig): string {
  return config.channel.repo
}
