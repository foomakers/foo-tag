import { ZodError } from 'zod'
import { loadConfig, openDbReadOnly, MIGRATIONS, type AppConfig, type Db } from '@learnn/shared'
import { INTEGRITY_MIGRATIONS } from '@learnn/integrity'
import { fail, pass, type Check } from './check.js'

export type Boot<T> = { value: T; check: Check } | { value?: undefined; check: Check }

/** Fail-closed config load; reports the Zod paths only, never values (no secret echo). */
export function bootstrapConfig(env: NodeJS.ProcessEnv): Boot<AppConfig> {
  try {
    return { value: loadConfig(env), check: pass('config', 'schema valid') }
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
    return { value: openDbReadOnly(path), check: pass('database', `opened ${path} read-only`) }
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err)
    return { check: fail('database', `cannot open ${path}: ${cause}`) }
  }
}

const TABLE = /CREATE TABLE IF NOT EXISTS (\w+)/

/** Read-only drift check: every table the migrations create must exist. */
export function migrationsCurrent(db: Db): Check {
  try {
    const have = new Set(
      (
        db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as {
          name: string
        }[]
      ).map(r => r.name),
    )
    const missing = [...MIGRATIONS, ...INTEGRITY_MIGRATIONS]
      .map(sql => TABLE.exec(sql)?.[1])
      .filter((t): t is string => t !== undefined && !have.has(t))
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
