import { ZodError } from 'zod'
import { declaredTrackerOf } from '@learnn/connectors'
import { hostConfig, loadConfig, StorageError, type AppConfig } from '@learnn/shared'
import { fail, pass, type Check } from './check.js'
import {
  ALLOWLIST_MIGRATION,
  openDbReadOnly,
  tableColumns,
  MIGRATIONS,
  type Db,
} from '@learnn/storage-sqlite'

export type Boot<T> = { value: T; check: Check } | { value?: undefined; check: Check }

/** Fail-closed config load; reports the Zod paths only, never values (no secret echo). */
export function bootstrapConfig(env: NodeJS.ProcessEnv): Boot<AppConfig> {
  try {
    return {
      value: hostConfig(loadConfig(env, declaredTrackerOf(process.cwd()))),
      check: pass('config', 'schema valid'),
    }
  } catch (err) {
    const detail =
      err instanceof ZodError
        ? err.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')
        : String(err instanceof Error ? err.message : err)
    return { check: fail('config', `invalid or missing: ${detail}`) }
  }
}

/** Open the DB read-only; an absent or unopenable file is reported, not thrown. */
export function bootstrapDb(path: string): Boot<Db> {
  try {
    const db = openDbReadOnly(path)
    try {
      db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()
    } catch (err) {
      db.close()
      throw err
    }
    return { value: db, check: pass('database', `opened ${path} read-only`) }
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err)
    return { check: fail('database', `cannot open ${path}: ${cause}`) }
  }
}

const CREDENTIAL_ERRORS = [
  'AccessDeniedException',
  'CredentialsProviderError',
  'ExpiredTokenException',
  'UnrecognizedClientException',
]

/** Fixed texts plus the AWS error name: the error text can carry env values. */
export function dynamoFailure(error: unknown): Check {
  const cause = error instanceof StorageError ? (error.cause ?? error) : error
  const { name, message } = cause instanceof Error ? cause : new Error()
  // `assertTable` throws a plain Error for a missing table.
  if (name === 'ResourceNotFoundException' || message.endsWith('does not exist'))
    return fail('database', 'the DYNAMODB_TABLE table does not exist')
  if (CREDENTIAL_ERRORS.includes(name))
    return fail('database', `AWS credentials missing or refused: ${name}`)
  return fail('database', `DynamoDB failed: ${name}`)
}

const REQUIRED_TABLES = [...MIGRATIONS, ALLOWLIST_MIGRATION].flatMap(sql =>
  Array.from(sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g), match => match[1]),
)

/**
 * Check shared and allowlist tables plus the service's `inputs.processed` column
 * without running any migrations.
 */
export function migrationsCurrent(db: Db): Check {
  try {
    const have = new Set(
      (
        db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as {
          name: string
        }[]
      ).map(r => r.name),
    )
    const missing = REQUIRED_TABLES.filter((t): t is string => t !== undefined && !have.has(t))
    if (have.has('inputs') && !tableColumns(db, 'inputs').includes('processed'))
      missing.push('inputs.processed')
    return missing.length === 0
      ? pass('migrations', 'current')
      : fail(
          'migrations',
          `stale schema, missing tables: ${missing.join(', ')}; start the service to migrate`,
        )
  } catch (err) {
    return fail(
      'migrations',
      `cannot read schema: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}
