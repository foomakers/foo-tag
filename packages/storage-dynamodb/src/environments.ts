import {
  environmentItemSchema,
  environmentNameKey,
  sortEnvironments,
  StorageError,
  type EnvironmentStore,
} from '@learnn/shared'
import type { Table } from './client.js'
import { P } from './keys.js'

const pk = P.environments
const ENV = 'ENV#'
const NAME = 'NAME#'
const DEFAULT = 'DEFAULT'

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
})
