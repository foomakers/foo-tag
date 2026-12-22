import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FakeReplica, runIntegrityMigrations } from '@learnn/integrity'
import { run } from '../index.js'
import { openDb } from '@learnn/storage-sqlite'

const setup = () => {
  const path = join(mkdtempSync(join(tmpdir(), 'agent-status-')), 'app.db')
  const db = openDb(path)
  runIntegrityMigrations(db)
  db.close()
  return path
}
const env = (DB_PATH: string): NodeJS.ProcessEnv => ({
  SLACK_BOT_TOKEN: 'a',
  SLACK_APP_TOKEN: 'a',
  SLACK_SIGNING_SECRET: 'a',
  SLACK_BOT_USER_ID: 'U1',
  SLACK_BOT_NAME: 'bot',
  ANTHROPIC_API_KEY: 'a',
  ANTHROPIC_MODEL: 'm',
  LEARNN_TAG_CHANNEL_ID: 'C1',
  LEARNN_TAG_REPO: 'org/repo',
  GITHUB_TOKEN: 'a',
  DB_PATH,
  SANDBOX_PROVIDER: 'managed-agents',
})
const fetch = async () => ({ status: 200, json: async () => ({}) })
const now = new Date('2026-01-01T01:00:00Z')

describe('agent status backup age from the replica', () => {
  it('shows the age of the newest replica point', async () => {
    const replica = new FakeReplica({ points: [{ id: 'g', at: new Date('2026-01-01T00:30:00Z') }] })
    const r = await run(['status'], { env: env(setup()), fetch, now, replica })
    expect(r.output).toContain('last backup age: 30 min')
  })
  it('an unreachable replica is shown, never as a fresh age', async () => {
    const replica = new FakeReplica({ points: [], listError: new Error('ECONNREFUSED') })
    const r = await run(['status'], { env: env(setup()), fetch, now, replica })
    expect(r.code).toBe(0)
    expect(r.output).toContain('last backup age: replica unreachable')
  })
  it('an empty replica reads as no backup yet', async () => {
    const r = await run(['status'], {
      env: env(setup()),
      fetch,
      now,
      replica: new FakeReplica({ points: [] }),
    })
    expect(r.output).toContain('last backup age: no backup yet')
  })
})
