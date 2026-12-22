import type { StorageHandle, StoragePorts } from '@learnn/shared'
import { collaborationStore } from './collaboration.js'
import { integrityStore } from './integrity.js'
import { sessionStore } from './session.js'
import { slackStore } from './slack.js'
import { configStore } from './config.js'
import { createDocClient, Table, type DynamoConfig } from './client.js'
import { tableExists } from './test-utils.js'

export * from './client.js'
export * from './keys.js'
export { configStore, seedFromConfig } from './config.js'

/** Ports over an existing table. Grows per bounded context (T-3..T-6). */
export function createStoragePorts(table: Table): Partial<StoragePorts> {
  return {
    collaboration: collaborationStore(table),
    config: configStore(table),
    integrity: integrityStore(table),
    session: sessionStore(table),
    slack: slackStore(table),
  }
}

/** Fails fast naming the table when it does not exist. */
export async function assertTable(config: DynamoConfig): Promise<void> {
  if (!(await tableExists(createDocClient(config), config.table)))
    throw new Error(`DynamoDB table "${config.table}" does not exist`)
}

export type { StorageHandle }
