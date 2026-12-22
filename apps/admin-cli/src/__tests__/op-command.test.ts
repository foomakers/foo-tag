import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { runAllowlistMigration, SqliteAllowlistStore } from '@learnn/collaboration'
import { GitHubWriteConnector } from '@learnn/connectors'
import { FakeGitHubWriteApi } from '@learnn/connectors/test-utils'
import {
  getOperation,
  listAudit,
  markInFlight,
  recordPlanned,
  runIntegrityMigrations,
  settle,
} from '@learnn/integrity'
import { run } from '../index.js'
import type { Fetch } from '../probes.js'
import { openDb } from '@learnn/storage-sqlite'

const bot = { ok: true, team_id: 'T1', user_id: 'U9', bot_id: 'B9' }
const slack =
  (operatorId: string): Fetch =>
  async (_url, init) => {
    const auth = new Headers(init?.headers).get('authorization')
    return {
      status: 200,
      json: async () =>
        auth === 'Bearer xoxp' ? { ok: true, team_id: 'T1', user_id: operatorId } : bot,
    }
  }
const ref = 'https://github.com/o/r/issues/1'

function setup(operatorId: string) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-op-'))
  const path = join(dir, 'service.db')
  const db = openDb(path)
  onTestFinished(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  runAllowlistMigration(db)
  runIntegrityMigrations(db)
  new SqliteAllowlistStore(db).add('C1', 'U1', 'admin')
  const id = recordPlanned(db, { runId: 'r', type: 'issue.create', idempotencyKey: 'k' })
  markInFlight(db, id)
  settle(db, id, 'uncertain')
  const api = new FakeGitHubWriteApi()
  api.landed.push({ url: ref, body: 'x' })
  const connector = new GitHubWriteConnector(api)
  const env: NodeJS.ProcessEnv = {
    DB_PATH: path,
    SLACK_USER_TOKEN: 'xoxp',
    SLACK_BOT_TOKEN: 'xoxb',
  }
  return { db, id, api, deps: { env, fetch: slack(operatorId), connectors: () => connector } }
}

describe('agent op command', () => {
  it('admin links an uncertain operation; audit names the Slack user', async () => {
    const { db, id, deps } = setup('U1')
    const res = await run(['op', String(id), 'link', ref], deps)
    expect(res.code).toBe(0)
    expect(getOperation(db, id)?.state).toBe('succeeded')
    expect(listAudit(db, id)[0]).toMatchObject({ actor: 'U1', action: 'link' })
  })

  it('non-admin is refused and nothing changes', async () => {
    const { db, id, deps } = setup('U2')
    const res = await run(['op', String(id), 'link', ref], deps)
    expect(res.code).toBe(1)
    expect(getOperation(db, id)?.state).toBe('uncertain')
    expect(listAudit(db, id)).toEqual([])
  })

  it.each([[['op']], [['op', 'x', 'link', 'r']], [['op', '1', 'link']], [['op', '1', 'nope']]])(
    'bad usage %o → exit 2',
    async argv => expect((await run(argv, setup('U1').deps)).code).toBe(2),
  )
})
