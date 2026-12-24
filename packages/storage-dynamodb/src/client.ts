import { DynamoDBClient, type DynamoDBClientConfig } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb'
import { ATOMIC_WRITE_LIMIT, StorageError } from '@learnn/shared'

/** DynamoDB item size limit. */
export const MAX_ITEM_BYTES = 400 * 1024

export interface DynamoConfig {
  readonly table: string
  /** Local endpoint (DynamoDB Local / emulator); unset ⇒ real AWS. */
  readonly endpoint?: string
  readonly region?: string
}

/** `DYNAMODB_TABLE` (required), `DYNAMODB_ENDPOINT` (optional), `AWS_REGION`. */
export function configFromEnv(env: Record<string, string | undefined>): DynamoConfig {
  const table = env['DYNAMODB_TABLE']
  if (!table) throw new Error('DYNAMODB_TABLE is required when STORAGE=dynamodb')
  return {
    table,
    ...(env['DYNAMODB_ENDPOINT'] ? { endpoint: env['DYNAMODB_ENDPOINT'] } : {}),
    ...(env['AWS_REGION'] ? { region: env['AWS_REGION'] } : {}),
  }
}

export function createDocClient(config: DynamoConfig): DynamoDBDocumentClient {
  const options: DynamoDBClientConfig = { region: config.region ?? 'us-east-1' }
  if (config.endpoint) {
    options.endpoint = config.endpoint
    options.credentials = { accessKeyId: 'local', secretAccessKey: 'local' }
  }
  return DynamoDBDocumentClient.from(new DynamoDBClient(options), {
    marshallOptions: { removeUndefinedValues: true },
  })
}

export type Item = { pk: string; sk: string } & Record<string, unknown>

const TRANSIENT = new Set([
  'ThrottlingException',
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'TransactionConflictException',
  'TransactionInProgressException',
  'InternalServerError',
  'ServiceUnavailable',
])

function name(e: unknown): string {
  return (e as { name?: string })?.name ?? ''
}

/** Maps a driver failure to `StorageError`: throttling/conflict ⇒ transient. */
export function mapError(e: unknown): StorageError {
  if (e instanceof StorageError) return e
  const reasons = (e as { CancellationReasons?: { Code?: string }[] }).CancellationReasons
  const transient =
    TRANSIENT.has(name(e)) ||
    (reasons?.some(r => r.Code === 'TransactionConflict' || r.Code === 'ThrottlingError') ?? false)
  const message = e instanceof Error ? e.message : String(e)
  return new StorageError(message, { cause: e, transient })
}

function assertSize(item: object): void {
  if (Buffer.byteLength(JSON.stringify(item)) > MAX_ITEM_BYTES)
    throw new StorageError(`item exceeds ${MAX_ITEM_BYTES} bytes (DynamoDB limit)`)
}

export interface Update {
  readonly expr: string
  readonly cond?: string
  readonly names?: Record<string, string>
  readonly values?: Record<string, unknown>
}

export type TxOp =
  | { put: Item; cond?: string; names?: Record<string, string>; values?: Record<string, unknown> }
  | ({ update: { pk: string; sk: string } } & Update)
  | {
      del: { pk: string; sk: string }
      cond?: string
      names?: Record<string, string>
      values?: Record<string, unknown>
    }
  | {
      check: { pk: string; sk: string }
      cond: string
      names?: Record<string, string>
      values?: Record<string, unknown>
    }

function txItem(TableName: string, op: TxOp) {
  if ('put' in op) {
    assertSize(op.put)
    return {
      Put: {
        TableName,
        Item: op.put,
        ConditionExpression: op.cond,
        ExpressionAttributeNames: op.names,
        ExpressionAttributeValues: op.values,
      },
    }
  }
  if ('update' in op)
    return {
      Update: {
        TableName,
        Key: op.update,
        UpdateExpression: op.expr,
        ConditionExpression: op.cond,
        ExpressionAttributeNames: op.names,
        ExpressionAttributeValues: op.values,
      },
    }
  if ('del' in op)
    return {
      Delete: {
        TableName,
        Key: op.del,
        ConditionExpression: op.cond,
        ExpressionAttributeNames: op.names,
        ExpressionAttributeValues: op.values,
      },
    }
  return {
    ConditionCheck: {
      TableName,
      Key: op.check,
      ConditionExpression: op.cond,
      ExpressionAttributeNames: op.names,
      ExpressionAttributeValues: op.values,
    },
  }
}

/** Thin single-table access: consistent reads, error mapping, `{applied}` on failed conditions. */
export class Table {
  constructor(
    readonly doc: DynamoDBDocumentClient,
    readonly name: string,
  ) {}

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (e) {
      throw mapError(e)
    }
  }

  async get<T extends Item = Item>(pk: string, sk: string): Promise<T | undefined> {
    const out = await this.run(() =>
      this.doc.send(
        new GetCommand({ TableName: this.name, Key: { pk, sk }, ConsistentRead: true }),
      ),
    )
    return out.Item as T | undefined
  }

  /** Put; with `cond`, returns false (nothing written) when it fails. */
  async put(
    item: Item,
    cond?: string,
    names?: Record<string, string>,
    values?: Record<string, unknown>,
  ): Promise<boolean> {
    assertSize(item)
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.name,
          Item: item,
          ConditionExpression: cond,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        }),
      )
      return true
    } catch (e) {
      if (name(e) === 'ConditionalCheckFailedException') return false
      throw mapError(e)
    }
  }

  /** Update; returns the new item, or undefined when the condition failed. */
  async update(pk: string, sk: string, u: Update): Promise<Item | undefined> {
    try {
      const out = await this.doc.send(
        new UpdateCommand({
          TableName: this.name,
          Key: { pk, sk },
          UpdateExpression: u.expr,
          ConditionExpression: u.cond,
          ExpressionAttributeNames: u.names,
          ExpressionAttributeValues: u.values,
          ReturnValues: 'ALL_NEW',
        }),
      )
      return out.Attributes as Item
    } catch (e) {
      if (name(e) === 'ConditionalCheckFailedException') return undefined
      throw mapError(e)
    }
  }

  async delete(pk: string, sk: string, cond?: string): Promise<boolean> {
    try {
      await this.doc.send(
        new DeleteCommand({ TableName: this.name, Key: { pk, sk }, ConditionExpression: cond }),
      )
      return true
    } catch (e) {
      if (name(e) === 'ConditionalCheckFailedException') return false
      throw mapError(e)
    }
  }

  /** Delete and return the old item (`undefined` when absent): one of N concurrent callers gets it. */
  async take(pk: string, sk: string): Promise<Item | undefined> {
    try {
      const out = await this.doc.send(
        new DeleteCommand({
          TableName: this.name,
          Key: { pk, sk },
          ConditionExpression: 'attribute_exists(pk)',
          ReturnValues: 'ALL_OLD',
        }),
      )
      return out.Attributes as Item | undefined
    } catch (e) {
      if (name(e) === 'ConditionalCheckFailedException') return undefined
      throw mapError(e)
    }
  }

  /** All items of a partition (optionally `sk` prefix), consistent, in `sk` order. */
  async query<T extends Item = Item>(pk: string, prefix = ''): Promise<T[]> {
    const items: T[] = []
    let start: Record<string, unknown> | undefined
    do {
      const out = await this.run(() =>
        this.doc.send(
          new QueryCommand({
            TableName: this.name,
            KeyConditionExpression: prefix ? 'pk = :pk AND begins_with(sk, :p)' : 'pk = :pk',
            ExpressionAttributeValues: prefix ? { ':pk': pk, ':p': prefix } : { ':pk': pk },
            ConsistentRead: true,
            ExclusiveStartKey: start,
          }),
        ),
      )
      items.push(...(out.Items as T[]))
      start = out.LastEvaluatedKey
    } while (start)
    return items
  }

  /** One consistent page of items within an inclusive sort-key range. */
  async rangePage(
    pk: string,
    range: { first: string; last: string },
    opts: { limit: number; newestFirst?: boolean; start?: Record<string, unknown> },
  ) {
    const out = await this.run(() =>
      this.doc.send(
        new QueryCommand({
          TableName: this.name,
          KeyConditionExpression: 'pk = :pk AND sk BETWEEN :first AND :last',
          ExpressionAttributeValues: { ':pk': pk, ':first': range.first, ':last': range.last },
          ConsistentRead: true,
          Limit: opts.limit,
          ScanIndexForward: !opts.newestFirst,
          ExclusiveStartKey: opts.start,
        }),
      ),
    )
    return { items: (out.Items ?? []) as Item[], next: out.LastEvaluatedKey }
  }

  /**
   * All-or-nothing write of ≤ {@link ATOMIC_WRITE_LIMIT} items. False (nothing written) when a
   * condition fails; throws `StorageError` otherwise.
   */
  async transact(ops: readonly TxOp[]): Promise<boolean> {
    if (ops.length > ATOMIC_WRITE_LIMIT)
      throw new StorageError(`transaction of ${ops.length} items exceeds ${ATOMIC_WRITE_LIMIT}`)
    const items = ops.map(op => txItem(this.name, op))
    try {
      await this.doc.send(new TransactWriteCommand({ TransactItems: items }))
      return true
    } catch (e) {
      const reasons = (e as { CancellationReasons?: { Code?: string }[] }).CancellationReasons
      if (
        name(e) === 'TransactionCanceledException' &&
        reasons?.some(r => r.Code === 'ConditionalCheckFailed') &&
        !reasons.some(r => r.Code === 'TransactionConflict' || r.Code === 'ThrottlingError')
      )
        return false
      throw mapError(e)
    }
  }

  /** Atomic per-name counter (`UpdateItem ADD`); gaps allowed, never reused. */
  async nextSeq(counter: string): Promise<number> {
    const out = await this.update('SEQ', counter, {
      expr: 'ADD #n :one',
      names: { '#n': 'n' },
      values: { ':one': 1 },
    })
    return out?.['n'] as number
  }
}
