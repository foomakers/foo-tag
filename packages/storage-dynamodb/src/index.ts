import type { StorageHandle, StoragePorts } from '@learnn/shared'
import { collaborationStore } from './collaboration.js'
import { connectorsStore } from './connectors.js'
import { executionStore } from './execution.js'
import { telegramStore } from './telegram.js'
import { integrityStore } from './integrity.js'
import { sessionStore } from './session.js'
import { slackStore } from './slack.js'
import { configStore } from './config.js'
import { configFromEnv, createDocClient, Table, type DynamoConfig } from './client.js'
import { tableExists } from './test-utils.js'

export * from './client.js'
export * from './keys.js'
export { configStore, seedFromConfig } from './config.js'

/** Every storage port over an existing table. */
export function createStoragePorts(table: Table): StoragePorts {
  return {
    collaboration: collaborationStore(table),
    config: configStore(table),
    connectors: connectorsStore(table),
    execution: executionStore(table),
    integrity: integrityStore(table),
    session: sessionStore(table),
    slack: slackStore(table),
    telegram: telegramStore(table),
  }
}

/** Fails fast naming the table when it does not exist. */
export async function assertTable(config: DynamoConfig): Promise<void> {
  if (!(await tableExists(createDocClient(config), config.table)))
    throw new Error(`DynamoDB table "${config.table}" does not exist`)
}

export type { StorageHandle }

/** `STORAGE=dynamodb` composition: env config, fail-fast on a missing table, every port. */
export async function openDynamoPorts(
  env: Record<string, string | undefined>,
): Promise<StoragePorts> {
  const config = configFromEnv(env)
  await assertTable(config)
  return createStoragePorts(new Table(createDocClient(config), config.table))
}
