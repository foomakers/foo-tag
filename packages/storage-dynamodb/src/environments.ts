import {
  channelDefaultsSchema,
  cloudEnvironmentSchema,
  environmentItemSchema,
  environmentNameKey,
  sortEnvironments,
  StorageError,
  type CloudEnvironmentStore,
  type EnvironmentItem,
  type EnvironmentSeed,
  type EnvironmentStore,
} from '@learnn/shared'
import type { Table, TxOp } from './client.js'
import { P } from './keys.js'

const pk = P.environments
const ENV = 'ENV#'
const NAME = 'NAME#'
const CLOUD = 'CLOUD#'
const DEFAULT = 'DEFAULT'
const SEED_ATTEMPTS = 10
const ABSENT = 'attribute_not_exists(pk)'

const environmentWrites = (doc: EnvironmentItem): TxOp[] => {
  const nameKey = environmentNameKey(doc.name)
  return [
    { put: { pk, sk: NAME + nameKey, id: doc.id }, cond: ABSENT },
    { put: { pk, sk: ENV + doc.id, nameKey, doc }, cond: ABSENT },
  ]
}

/** Nothing to write when the channel already has an environment. */
async function channelWrites(
  t: Table,
  { channelId, environmentId }: EnvironmentSeed['channels'][number],
): Promise<TxOp[]> {
  const key = { pk: P.channelDefaults, sk: channelId }
  const item = await t.get(key.pk, key.sk)
  if (!item)
    return [
      {
        put: { ...key, doc: channelDefaultsSchema.parse({ channelId, environmentId }) },
        cond: ABSENT,
      },
    ]
  if (channelDefaultsSchema.parse(item['doc']).environmentId !== undefined) return []
  return [
    {
      update: key,
      expr: 'SET doc.environmentId = :id',
      cond: 'attribute_exists(pk) AND attribute_not_exists(doc.environmentId)',
      values: { ':id': environmentId },
    },
  ]
}

/** Every seed writes `DEFAULT`, so of two at once one wins; the other reads again and finds it. */
async function applySeed(t: Table, seed: EnvironmentSeed): Promise<boolean> {
  const docs = seed.environments.map(e => environmentItemSchema.parse(e))
  for (let attempt = 1; attempt <= SEED_ATTEMPTS; attempt++) {
    if ((await t.query(pk, ENV)).length > 0) return false
    const channels = await Promise.all(seed.channels.map(c => channelWrites(t, c)))
    try {
      const applied = await t.transact([
        { put: { pk, sk: DEFAULT, id: seed.orgDefault }, cond: ABSENT },
        ...docs.flatMap(environmentWrites),
        ...channels.flat(),
      ])
      if (applied) return true
    } catch (e) {
      if (!(e instanceof StorageError && e.transient)) throw e
      await new Promise(r => setTimeout(r, Math.random() * 10 * attempt))
    }
  }
  throw new StorageError('the environment seed kept conflicting', { transient: true })
}

/** A name is unique through its lock item, written in the same transaction as the environment. */
export const environmentStore = (t: Table): EnvironmentStore => ({
  putEnvironment: async environment => {
    const doc = environmentItemSchema.parse(environment)
    const nameKey = environmentNameKey(doc.name)
    const previous = (await t.get(pk, ENV + doc.id))?.['nameKey'] as string | undefined
    const saved = await t.transact([
      {
        put: { pk, sk: NAME + nameKey, id: doc.id },
        cond: 'attribute_not_exists(pk) OR id = :id',
        values: { ':id': doc.id },
      },
      {
        put: { pk, sk: ENV + doc.id, nameKey, doc },
        ...(previous === undefined
          ? { cond: 'attribute_not_exists(pk)' }
          : { cond: 'nameKey = :previous', values: { ':previous': previous } }),
      },
      ...(previous !== undefined && previous !== nameKey
        ? [{ del: { pk, sk: NAME + previous } }]
        : []),
    ])
    if (saved) return true
    const owner = (await t.get(pk, NAME + nameKey))?.['id']
    if (owner !== undefined && owner !== doc.id) return false
    throw new StorageError('the environment was renamed meanwhile', { transient: true })
  },
  getEnvironment: async id => {
    const item = await t.get(pk, ENV + id)
    return item && environmentItemSchema.parse(item['doc'])
  },
  listEnvironments: async () =>
    sortEnvironments((await t.query(pk, ENV)).map(i => environmentItemSchema.parse(i['doc']))),
  setOrgDefaultEnvironment: id =>
    t.transact([
      { check: { pk, sk: ENV + id }, cond: 'attribute_exists(pk)' },
      { put: { pk, sk: DEFAULT, id } },
    ]),
  getOrgDefaultEnvironment: async () => (await t.get(pk, DEFAULT))?.['id'] as string | undefined,
  applyEnvironmentSeed: seed => applySeed(t, seed),
})

export const cloudEnvironmentStore = (t: Table): CloudEnvironmentStore => ({
  getCloudEnvironment: async environmentId => {
    const item = await t.get(pk, CLOUD + environmentId)
    return item && cloudEnvironmentSchema.parse(item['doc'])
  },
  putCloudEnvironment: async (environmentId, cloud) => {
    await t.put({ pk, sk: CLOUD + environmentId, doc: cloudEnvironmentSchema.parse(cloud) })
  },
})
