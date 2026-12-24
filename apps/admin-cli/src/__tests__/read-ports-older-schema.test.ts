import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { readUncertainOperations, readLastBackupAgeMs } from '@learnn/integrity'
import { openDb, openDbReadOnly } from '@learnn/storage-sqlite'
import { run } from '../index.js'
import { readPorts } from '../ports.js'

const UNAVAILABLE = { available: false }
let dir: string | undefined

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

/** A database from before the read models: only an `inputs` table without `processed`. */
function olderSchemaDb(): string {
  dir = mkdtempSync(join(tmpdir(), 'older-schema-'))
  const path = join(dir, 'service.db')
  const db = openDb(path)
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[]
  for (const { name } of tables) db.exec(`DROP TABLE ${name}`)
  db.exec('CREATE TABLE inputs (id INTEGER PRIMARY KEY, text TEXT NOT NULL)')
  db.close()
  return path
}

it('read ports on an older schema report unavailable and never throw', async () => {
  const db = openDbReadOnly(olderSchemaDb())
  try {
    const ports = readPorts(db)
    expect(await ports.collaboration.queueDepth()).toEqual(UNAVAILABLE)
    expect(await ports.collaboration.uncertainRepositoryNotices()).toEqual(UNAVAILABLE)
    expect(await ports.connectors.states()).toEqual(UNAVAILABLE)
    expect(await ports.session.runCounts()).toEqual(UNAVAILABLE)
    expect(await ports.session.budgetConsumption()).toEqual(UNAVAILABLE)
    expect(await ports.session.activeSkillRuns()).toEqual(UNAVAILABLE)
    expect(await ports.session.queuedJobs(true)).toEqual(UNAVAILABLE)
    expect(await readUncertainOperations(ports.integrity)).toEqual(UNAVAILABLE)
    expect(await readLastBackupAgeMs(ports.integrity)).toEqual(UNAVAILABLE)
  } finally {
    db.close()
  }
})

it('status on an older schema prints "not available" lines and exits 0', async () => {
  const env = {
    DB_PATH: olderSchemaDb(),
    SLACK_BOT_TOKEN: 'secret',
    SLACK_APP_TOKEN: 'secret',
    SLACK_SIGNING_SECRET: 'secret',
    SLACK_BOT_USER_ID: 'bot',
    SLACK_BOT_NAME: 'bot',
    ANTHROPIC_API_KEY: 'secret',
    ANTHROPIC_MODEL: 'model',
    FOO_TAG_CHANNEL_ID: 'C',
    FOO_TAG_REPO: 'org/repo',
  }
  const result = await run(['status'], {
    env,
    fetch: async () => {
      throw Error('unexpected network')
    },
  })
  expect(result.code).toBe(0)
  for (const line of [
    'queue depth: not available',
    'active runs: not available',
    'queued runs: not available',
    'blocked runs: not available',
    'uncertain operations: not available',
    'uncertain App refusals: not available',
    'budget consumed: not available',
    'last backup age: not available',
    'connector: not available',
  ])
    expect(result.output).toContain(line)
})
