import { writeFileSync } from 'node:fs'
import { testTempDir } from './temp-dir.js'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { run } from '../index.js'
import type { Deps, Fetch } from '../probes.js'
import {
  openDb,
  openExistingDb,
  tableColumns,
  runAllowlistMigration,
  SqliteInputStore,
} from '@learnn/storage-sqlite'

const okFetch: Fetch = async url => ({ status: 200, json: async () => ({ ok: true, url }) })
const dir = (): string => testTempDir('agent-svc-')

const envFor = (dbPath: string): NodeJS.ProcessEnv => ({
  SLACK_BOT_TOKEN: 'xoxb-secret',
  SLACK_APP_TOKEN: 'xapp-secret',
  SLACK_SIGNING_SECRET: 'sign-secret',
  SLACK_BOT_USER_ID: 'U1',
  SLACK_BOT_NAME: 'bot',
  ANTHROPIC_API_KEY: 'sk-secret',
  ANTHROPIC_MODEL: 'm',
  FOO_TAG_CHANNEL_ID: 'C1',
  FOO_TAG_REPO: 'org/repo',
  GITHUB_TOKEN: 'ghp-secret',
  DB_PATH: dbPath,
  STORAGE_ENDPOINT: 'http://minio:9000',
  SANDBOX_PROVIDER: 'managed-agents',
})
const deps = (dbPath: string): Deps => ({ env: envFor(dbPath), fetch: okFetch })

/** Apply the same migrations as apps/service/src/main.ts. */
const serviceDb = (name = 'svc.db', mutate?: (db: ReturnType<typeof openDb>) => void): string => {
  const path = join(dir(), name)
  const db = openDb(path)
  try {
    runAllowlistMigration(db)
    new SqliteInputStore(db)
    mutate?.(db)
  } finally {
    db.close()
  }
  return path
}

describe('doctor migrations vs the service composition root (r0-1)', () => {
  it('W-r0-1a: service-created DB is current, exit 0', async () => {
    const r = await run(['doctor'], deps(serviceDb()))
    expect(r.output).toContain('PASS migrations: current')
    expect(r.code).toBe(0)
  })
  it.each(['allowlist', 'allowlist_seeds'])(
    'reports missing %s without creating it and passes after migration',
    async table => {
      const path = serviceDb('stale.db', db => db.exec(`DROP TABLE ${table}`))
      const stale = await run(['doctor'], deps(path))
      expect(stale.code).toBe(1)
      expect(stale.output).toContain(`FAIL migrations: stale schema, missing tables: ${table};`)

      const db = openExistingDb(path)
      try {
        expect(tableColumns(db, table)).toEqual([])
        runAllowlistMigration(db)
      } finally {
        db.close()
      }
      const migrated = await run(['doctor'], deps(path))
      expect(migrated.code).toBe(0)
      expect(migrated.output).toContain('PASS migrations: current')
    },
  )
  it('W-r0-1b: inputs without the service-applied processed column is stale', async () => {
    const path = join(dir(), 'old.db')
    const db = openDb(path)
    db.close()
    const r = await run(['doctor'], deps(path))
    expect(r.code).toBe(1)
    expect(r.output).toContain('FAIL migrations')
    expect(r.output).toContain('processed')
    expect(r.output).not.toContain('manifests')
  })
  it('C-r0-1c: DB missing a shared table is stale', async () => {
    const path = serviceDb('gone.db', db => db.exec('DROP TABLE raw_events'))
    const r = await run(['doctor'], deps(path))
    expect(r.code).toBe(1)
    expect(r.output).toContain('FAIL migrations')
    expect(r.output).toContain('raw_events')
  })
})

describe('unopenable DB is reported, not thrown (r0-2)', () => {
  const notDb = (): string => {
    const path = join(dir(), 'text.db')
    writeFileSync(path, 'this is plain text, not a sqlite database\n'.repeat(50))
    return path
  }
  it('W-r0-2a: status on a non-SQLite file resolves code 1 FAIL database', async () => {
    const r = await run(['status'], deps(notDb()))
    expect(r.code).toBe(1)
    expect(r.output).toContain('FAIL database')
  })
  it('W-r0-2b: doctor on a non-SQLite file does not PASS database', async () => {
    const r = await run(['doctor'], deps(notDb()))
    expect(r.code).toBe(1)
    expect(r.output).toContain('FAIL database')
    expect(r.output).not.toContain('PASS database')
  })
  it('C-r0-2c: absent DB file is a FAIL database (already correct)', async () => {
    const r = await run(['status'], deps(join(dir(), 'absent.db')))
    expect(r.code).toBe(1)
    expect(r.output).toContain('FAIL database')
  })
})
