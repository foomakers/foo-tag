import { resolveChannelSkills, type SkillSet } from '@learnn/execution'
import type { MarketplaceStore } from '@learnn/shared'

export type PluginStore = Pick<MarketplaceStore, 'listMarketplaces' | 'listPluginEnablements'>

/** Adds the plugins on in the channel now to a repository's skills. */
export const channelSkills =
  (store: PluginStore) =>
  async (channelId: string, repository: SkillSet): Promise<SkillSet> => {
    const [marketplaces, enablements] = await Promise.all([
      store.listMarketplaces(),
      store.listPluginEnablements(),
    ])
    return resolveChannelSkills({ repository, marketplaces, enablements, channelId })
  }
