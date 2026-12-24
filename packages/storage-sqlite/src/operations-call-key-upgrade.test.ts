import Database from 'better-sqlite3'
import { expect, it, onTestFinished } from 'vitest'
import { runIntegrityMigrations } from './integrity-schema.js'
import { integrityStore } from './integrity.js'

it('adds call keys to an existing operations table without touching its rows', async () => {
  const db = new Database(':memory:')
  onTestFinished(() => void db.close())
  // The table before Connector writes existed.
  db.exec(`CREATE TABLE operations (
     id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, type TEXT NOT NULL,
     status TEXT NOT NULL, detail TEXT, idempotency_key TEXT, input_json TEXT, external_ref TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')))`)
  db.exec(
    `INSERT INTO operations (run_id, type, status) VALUES ('r1', 'issue.create', 'uncertain')`,
  )

  runIntegrityMigrations(db)
  runIntegrityMigrations(db)

  const store = integrityStore(db)
  const call = { runId: 'r1', type: 'crm.create', input: {}, callKey: 'c1' }
  expect(await store.planCall(call)).toEqual({ planned: true, id: 2 })
  expect(await store.getOperation(1)).toMatchObject({ type: 'issue.create', state: 'uncertain' })
})
