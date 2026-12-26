import {
  marketplaceKey,
  marketplaceSchema,
  pluginEnablementSchema,
  pluginKey,
  type MarketplaceStore,
  type PluginEnablement,
} from '@learnn/shared'
import type { Table } from './client.js'
import { P } from './keys.js'

const pk = P.config
const MARKET = 'MARKETPLACE#'
const PLUGIN = 'PLUGIN#'

const enablementItem = (enablement: PluginEnablement) => {
  const doc = pluginEnablementSchema.parse(enablement)
  return { pk, sk: PLUGIN + pluginKey(doc), doc }
}

export const marketplaceStore = (t: Table): MarketplaceStore => ({
  putMarketplace: async (marketplace, off = []) => {
    const doc = marketplaceSchema.parse(marketplace)
    const { repo, revision } = doc
    const sk = MARKET + marketplaceKey(repo)
    return t.transact([
      {
        put: { pk, sk, revision, doc },
        ...(revision === 1
          ? { cond: 'attribute_not_exists(pk)' }
          : { cond: 'revision = :previous', values: { ':previous': revision - 1 } }),
      },
      ...off.map(plugin => ({ put: enablementItem({ repo, plugin, scope: 'off' }) })),
    ])
  },
  getMarketplace: async repo => {
    const item = await t.get(pk, MARKET + marketplaceKey(repo))
    return item && marketplaceSchema.parse(item['doc'])
  },
  listMarketplaces: async () =>
    (await t.query(pk, MARKET)).map(i => marketplaceSchema.parse(i['doc'])),
  putPluginEnablement: async enablement => {
    await t.put(enablementItem(enablement))
  },
  listPluginEnablements: async () =>
    (await t.query(pk, PLUGIN)).map(i => pluginEnablementSchema.parse(i['doc'])),
})
