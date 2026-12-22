import { SqliteAllowlistStore, type AllowlistGrant } from './allowlist.js'
import { isAdmin } from './authorize.js'
import { type Db } from '@learnn/storage-sqlite'

export interface GrantChange {
  channelId: string
  operatorId: string
  targetId: string
  action: 'add' | 'remove'
  grant: AllowlistGrant
}

/** The caller authenticates the operator. Check their current role in the write transaction. */
export function manageGrant(db: Db, change: GrantChange): 'applied' | 'admin-required' {
  const { channelId, operatorId, targetId, action, grant } = change
  const store = new SqliteAllowlistStore(db)
  return db
    .transaction(() => {
      if (!isAdmin(store, channelId, operatorId)) return 'admin-required'
      store[action](channelId, targetId, grant)
      return 'applied'
    })
    .immediate()
}
