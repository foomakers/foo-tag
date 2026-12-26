import { randomUUID } from 'node:crypto'
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb'
import { paginateScan, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { createDocClient, Table, type DynamoConfig, type Item } from './client.js'

/** Intercept writes while keeping reads and the supplied write operation on the real table. */
export function interceptWrites(
  table: Table,
  write: <T>(apply: () => Promise<T>) => Promise<T>,
): Table {
  return Object.assign(new Table(table.doc, table.name), {
    put: (...args: Parameters<Table['put']>) => write(() => table.put(...args)),
    update: (...args: Parameters<Table['update']>) => write(() => table.update(...args)),
    transact: (...args: Parameters<Table['transact']>) => write(() => table.transact(...args)),
  })
}

/** Local DynamoDB endpoint for tests; unset ⇒ DynamoDB suites skip (CI always sets it). */
export const testEndpoint = (): string | undefined => process.env['DYNAMODB_ENDPOINT']

/** Creates the single table (`pk` HASH, `sk` RANGE, on-demand). Test helper; real table: #133. */
export async function createTable(doc: DynamoDBDocumentClient, name: string): Promise<void> {
  await doc.send(
    new CreateTableCommand({
      TableName: name,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
    }),
  )
  await waitUntilTableExists({ client: doc, maxWaitTime: 30 }, { TableName: name })
}

export async function tableExists(doc: DynamoDBDocumentClient, name: string): Promise<boolean> {
  try {
    await doc.send(new DescribeTableCommand({ TableName: name }))
    return true
  } catch (e) {
    if ((e as { name?: string }).name === 'ResourceNotFoundException') return false
    throw e
  }
}

export interface TestTable {
  readonly table: Table
  readonly config: DynamoConfig
  /** Every item in the table. */
  scan(): Promise<Item[]>
  drop(): Promise<void>
}

/** A fresh, uniquely named table on the local endpoint. */
export async function openTestTable(): Promise<TestTable> {
  const endpoint = testEndpoint()
  if (!endpoint) throw new Error('DYNAMODB_ENDPOINT is not set')
  const config: DynamoConfig = { table: `test-${randomUUID()}`, endpoint }
  const doc = createDocClient(config)
  await createTable(doc, config.table)
  return {
    table: new Table(doc, config.table),
    config,
    scan: async () => {
      const items: Item[] = []
      for await (const page of paginateScan({ client: doc }, { TableName: config.table }))
        items.push(...((page.Items ?? []) as Item[]))
      return items
    },
    drop: async () => {
      await doc.send(new DeleteTableCommand({ TableName: config.table })).catch(() => undefined)
    },
  }
}
