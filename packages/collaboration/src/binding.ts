import type { AppConfig, ChannelBinding, ConfigStore } from '@learnn/shared'

/** The binding for a channel: exact, case-sensitive id match; none for an unknown or empty id. */
export function findBinding(config: AppConfig, channelId: string): ChannelBinding | undefined {
  return config.channels.find(binding => binding.channelId === channelId)
}

/** Which channels the bot acts in: those with a stored binding, repository or not. */
export interface BindingReader {
  isKnown(channelId: string): Promise<boolean>
}

const BINDINGS_TTL_MS = 60_000

/**
 * The one channel gate, read from the store at most once per 60 s: a channel linked in the console
 * is known within that time. Fails closed: an unreadable store knows no channel.
 */
export function bindingReader(
  store: Pick<ConfigStore, 'listBindings'>,
  { now = Date.now, onError }: { now?: () => number; onError: (error: unknown) => void },
): BindingReader {
  let known: { at: number; ids: Set<string> } | undefined
  let reading: Promise<Set<string>> | undefined
  const read = async () => {
    const at = now()
    const ids = new Set((await store.listBindings()).map(b => b.channelId))
    known = { at, ids }
    return ids
  }
  const current = () => {
    if (known && now() - known.at < BINDINGS_TTL_MS) return known.ids
    return (reading ??= read().finally(() => (reading = undefined)))
  }
  return {
    isKnown: async channelId => {
      try {
        return (await current()).has(channelId)
      } catch (error) {
        onError(error)
        return false
      }
    },
  }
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
