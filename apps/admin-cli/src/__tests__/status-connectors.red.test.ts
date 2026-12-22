import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { run } from '../index.js'
import type { Deps } from '../probes.js'
import { openDb } from '@learnn/storage-sqlite'

type TestDb = ReturnType<typeof openDb>

const tmpDb = (setup: (db: TestDb) => void): string => {
  const path = join(mkdtempSync(join(tmpdir(), 'agent-conn-')), 'app.db')
  const db = openDb(path)
  setup(db)
  db.close()
  return path
}

const env = (dbPath: string): NodeJS.ProcessEnv => ({
  SLACK_BOT_TOKEN: 'xoxb-secret',
  SLACK_APP_TOKEN: 'xapp-secret',
  SLACK_SIGNING_SECRET: 'sign-secret',
  SLACK_BOT_USER_ID: 'U1',
  SLACK_BOT_NAME: 'bot',
  ANTHROPIC_API_KEY: 'sk-secret',
  ANTHROPIC_MODEL: 'm',
  LEARNN_TAG_CHANNEL_ID: 'C1',
  LEARNN_TAG_REPO: 'org/repo',
  GITHUB_TOKEN: 'ghp-secret',
  DB_PATH: dbPath,
  STORAGE_ENDPOINT: 'http://minio:9000',
  SANDBOX_PROVIDER: 'managed-agents',
})

const statusOf = async (path: string): Promise<{ code: number; output: string }> => {
  const deps: Deps = {
    env: env(path),
    fetch: async () => ({ status: 200, json: async () => ({}) }),
    now: new Date('2026-01-01T00:30:00Z'),
  }
  return run(['status'], deps)
}

const connectorLines = (output: string): string[] =>
  output.split('\n').filter(l => /connector/i.test(l))

const ensureTables = (db: TestDb): void => {
  db.exec(
    `CREATE TABLE IF NOT EXISTS connector_state (connector TEXT PRIMARY KEY, status TEXT NOT NULL, reason TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  )
  db.exec(
    `CREATE TABLE IF NOT EXISTS connector_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, connector TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  )
}

describe('agent status connector lines (AC-4, PRD Epic 3 AC3)', () => {
  it('W1 revoked github: line names connector, unavailable, reason revoked, depth counts queued only (not running/blocked/done)', async () => {
    const path = tmpDb(db => {
      ensureTables(db)
      db.exec(
        `INSERT INTO connector_state (connector, status, reason) VALUES ('github','unavailable','revoked')`,
      )
      db.exec(
        `INSERT INTO connector_queue (connector, payload, status) VALUES ('github','a','queued'),('github','b','queued'),('github','r','running'),('github','k','blocked'),('github','c','done')`,
      )
    })
    const r = await statusOf(path)
    expect(r.code).toBe(0)
    const lines = connectorLines(r.output).filter(l => l.includes('github'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/unavailable/)
    expect(lines[0]).toMatch(/revoked/)
    expect(lines[0]).toMatch(/\b2\b/)
    expect(lines[0]).not.toMatch(/\b[345]\b/)
  })

  it('W2 transient-timeout reason is reported as its own reason, not revoked', async () => {
    const path = tmpDb(db => {
      ensureTables(db)
      db.exec(
        `INSERT INTO connector_state (connector, status, reason) VALUES ('github','unavailable','transient-timeout')`,
      )
    })
    const lines = connectorLines((await statusOf(path)).output).filter(l => l.includes('github'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/unavailable/)
    expect(lines[0]).toMatch(/transient-timeout/)
    expect(lines[0]).not.toMatch(/revoked/)
    expect(lines[0]).toMatch(/\b0\b/)
  })

  it('W3 one line per connector; each tracked independently; a queue-only connector (no state row) reads as available with its depth', async () => {
    const path = tmpDb(db => {
      ensureTables(db)
      db.exec(
        `INSERT INTO connector_state (connector, status, reason) VALUES ('github','unavailable','revoked')`,
      )
      db.exec(
        `INSERT INTO connector_state (connector, status, reason) VALUES ('notion','available',NULL)`,
      )
      db.exec(`INSERT INTO connector_queue (connector, payload) VALUES ('notion','x')`)
      db.exec(
        `INSERT INTO connector_queue (connector, payload) VALUES ('linear','p'),('linear','q')`,
      )
    })
    const out = (await statusOf(path)).output
    const gh = connectorLines(out).filter(l => l.includes('github'))
    const nt = connectorLines(out).filter(l => l.includes('notion'))
    const ln = connectorLines(out).filter(l => l.includes('linear'))
    expect(gh).toHaveLength(1)
    expect(nt).toHaveLength(1)
    expect(ln).toHaveLength(1)
    expect(gh[0]).toMatch(/unavailable.*revoked|revoked.*unavailable/)
    expect(nt[0]).not.toMatch(/unavailable|revoked/)
    expect(nt[0]).toMatch(/\b1\b/)
    expect(ln[0]).not.toMatch(/unavailable|revoked/)
    expect(ln[0]).toMatch(/\b2\b/)
  })

  it('W4 connector tables absent: a connector line reports "not available", exit 0', async () => {
    const path = tmpDb(db => {
      db.exec('DROP TABLE IF EXISTS connector_state')
      db.exec('DROP TABLE IF EXISTS connector_queue')
    })
    const r = await statusOf(path)
    expect(r.code).toBe(0)
    const lines = connectorLines(r.output)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/not available/)
  })

  it('W5 blocked rows: the connector line reports the blocked count distinctly from queued depth', async () => {
    const path = tmpDb(db => {
      ensureTables(db)
      db.exec(
        `INSERT INTO connector_state (connector, status, reason) VALUES ('github','unavailable','revoked')`,
      )
      db.exec(
        `INSERT INTO connector_queue (connector, payload, status) VALUES ('github','a','queued'),('github','b','queued'),('github','c','queued'),('github','k1','blocked'),('github','k2','blocked'),('github','d','done')`,
      )
    })
    const lines = connectorLines((await statusOf(path)).output).filter(l => l.includes('github'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/blocked\D{0,3}\b2\b/)
    expect(lines[0]).toMatch(/\b3\b/)
    expect(lines[0]).not.toMatch(/blocked\D{0,3}\b3\b/)
    expect(lines[0]).not.toMatch(/\b[56]\b/)
  })

  it('C1 control: no connector rows -> no connector line, existing metric lines intact', async () => {
    const path = tmpDb(ensureTables)
    const r = await statusOf(path)
    expect(r.code).toBe(0)
    expect(connectorLines(r.output)).toHaveLength(0)
    expect(r.output).toContain('queue depth:')
    expect(r.output).toContain('last backup age:')
  })
})
