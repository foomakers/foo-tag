import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openDb, runMigrations } from '@learnn/shared'
import { runIntegrityMigrations } from '@learnn/integrity'
import { runAllowlistMigration, SqliteInputStore } from '@learnn/collaboration'
import { createBudget, getLimits, getTariff, setLimit, setTariff } from '@learnn/session'
import { exitCode, renderChecks } from '../render.js'
import { run } from '../index.js'
import { migrationsCurrent } from '../bootstrap.js'
import type { Deps, Fetch } from '../probes.js'

const okFetch: Fetch = async url => ({
  status: 200,
  json: async () => ({ ok: true, url }),
})

const tmpDb = (setup?: (db: ReturnType<typeof openDb>) => void): string => {
  const path = join(mkdtempSync(join(tmpdir(), 'agent-')), 'app.db')
  const db = openDb(path)
  runAllowlistMigration(db)
  new SqliteInputStore(db)
  runIntegrityMigrations(db)
  setup?.(db)
  db.close()
  return path
}

const envFor = (dbPath: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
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
  ...extra,
})

const deps = (env: NodeJS.ProcessEnv, fetch: Fetch = okFetch): Deps => ({ env, fetch })

describe('renderer and exit contract', () => {
  const checks = [
    { name: 'a', ok: true, detail: 'fine' },
    { name: 'b', ok: false, detail: 'broken' },
  ]
  it('prints one line per check', () => {
    expect(renderChecks(checks)).toBe('PASS a: fine\nFAIL b: broken')
  })
  it('exits 0 only when all pass', () => {
    expect(exitCode(checks)).toBe(1)
    expect(exitCode([checks[0]!])).toBe(0)
  })
})

describe('dispatch', () => {
  it('--help lists the commands', async () => {
    const r = await run(['--help'], deps({}))
    expect(r.code).toBe(0)
    for (const c of ['init', 'status', 'doctor', 'budget'])
      expect(r.output).toMatch(new RegExp(`^\\s+${c}\\b`, 'm'))
  })
  it('unknown command exits non-zero with usage', async () => {
    const r = await run(['nope'], deps({}))
    expect(r.code).not.toBe(0)
    expect(r.output).toContain('usage: agent')
  })
})

describe('agent budget', () => {
  it('persists and shows limits in micro-dollars', async () => {
    const path = tmpDb()
    const options = deps(envFor(path))
    expect((await run(['budget', 'set-limit', 'job', '2500'], options)).code).toBe(0)
    const db = openDb(path)
    const limits = getLimits(db)
    db.close()
    expect(limits).toEqual({ job: 2500 })
    const shown = await run(['budget', 'show'], options)
    expect(shown.code).toBe(0)
    expect(JSON.parse(shown.output)).toEqual(limits)
  })

  it('persists and shows a model tariff unchanged after a malformed update', async () => {
    const path = tmpDb()
    const options = deps(envFor(path))
    expect((await run(['budget', 'set-tariff', 'm', '3', '15'], options)).code).toBe(0)
    const invalid = await run(['budget', 'set-tariff', 'm', '7', '1.5'], options)
    expect(invalid.code).not.toBe(0)
    expect(invalid.output).not.toContain('secret')
    const db = openDb(path)
    const tariff = getTariff(db, 'm')
    db.close()
    expect(tariff).toEqual({ inputMicroPerToken: 3, outputMicroPerToken: 15 })
    const shown = await run(['budget', 'show', 'm'], options)
    expect(shown.code).toBe(0)
    expect(JSON.parse(shown.output)).toEqual(tariff)
  })
})

describe('agent init', () => {
  it('passes on a valid environment', async () => {
    const r = await run(['init'], deps(envFor(tmpDb())))
    expect(r.output).not.toContain('FAIL')
    expect(r.code).toBe(0)
  })
  it('missing config fails closed with the path and no secret values', async () => {
    const r = await run(['init'], deps(envFor(tmpDb(), { SLACK_BOT_TOKEN: undefined })))
    expect(r.code).toBe(1)
    expect(r.output).toContain('slack.botToken')
    expect(r.output).not.toContain('secret')
  })
  it('a broken surface fails only its own line', async () => {
    const fetch: Fetch = async url =>
      url.includes('slack.com')
        ? { status: 200, json: async () => ({ ok: false, error: 'invalid_auth' }) }
        : okFetch(url)
    const r = await run(['init'], deps(envFor(tmpDb()), fetch))
    expect(r.code).toBe(1)
    expect(r.output.split('\n').filter(l => l.startsWith('FAIL'))).toEqual([
      expect.stringContaining('slack: auth.test rejected (invalid_auth)'),
    ])
  })
  it('reports connector failures: missing token and HTTP 404', async () => {
    const noToken = await run(['init'], deps(envFor(tmpDb(), { GITHUB_TOKEN: undefined })))
    expect(noToken.output).toContain('FAIL connectors: GITHUB_TOKEN not set')
    const notFound = await run(
      ['init'],
      deps(envFor(tmpDb()), async url =>
        url.includes('github.com') ? { status: 404, json: async () => ({}) } : okFetch(url),
      ),
    )
    expect(notFound.output).toContain('FAIL connectors: github HTTP 404')
  })
  it('reports storage unset, unreachable and 5xx', async () => {
    const unset = await run(['init'], deps(envFor(tmpDb(), { STORAGE_ENDPOINT: undefined })))
    expect(unset.output).toContain('FAIL storage: STORAGE_ENDPOINT not set')
    const down = await run(
      ['init'],
      deps(envFor(tmpDb()), async url => {
        if (url.includes('minio')) throw new Error('ECONNREFUSED')
        return okFetch(url)
      }),
    )
    expect(down.output).toContain('FAIL storage: http://minio:9000 unreachable: ECONNREFUSED')
    const five = await run(
      ['init'],
      deps(envFor(tmpDb()), async url =>
        url.includes('minio') ? { status: 503, json: async () => ({}) } : okFetch(url),
      ),
    )
    expect(five.output).toContain('FAIL storage')
  })
  it('reports invalid binding and invalid sandbox config; docker-pi is valid', async () => {
    const badRepo = await run(['init'], deps(envFor(tmpDb(), { LEARNN_TAG_REPO: 'norepo' })))
    expect(badRepo.output).toContain('FAIL binding')
    const badSandbox = await run(['init'], deps(envFor(tmpDb(), { SANDBOX_PROVIDER: 'vm' })))
    expect(badSandbox.output).toContain('FAIL sandbox')
    const docker = await run(['init'], deps(envFor(tmpDb(), { SANDBOX_PROVIDER: 'docker-pi' })))
    expect(docker.code).toBe(0)
  })
  it('does not mutate the database file', async () => {
    const path = tmpDb()
    const before = readFileSync(path)
    await run(['init'], deps(envFor(path)))
    await run(['doctor'], deps(envFor(path)))
    await run(['status'], deps(envFor(path)))
    expect(readFileSync(path).equals(before)).toBe(true)
  })
})

describe('agent doctor', () => {
  it('healthy environment exits 0', async () => {
    const r = await run(['doctor'], deps(envFor(tmpDb())))
    expect(r.output).toContain('PASS migrations: current')
    expect(r.code).toBe(0)
  })
  it('missing DB is reported, not thrown', async () => {
    const r = await run(['doctor'], deps(envFor('/nonexistent/dir/app.db')))
    expect(r.code).toBe(1)
    expect(r.output).toContain('FAIL database')
  })
  it('unreachable service exits non-zero', async () => {
    const r = await run(
      ['doctor'],
      deps(envFor(tmpDb()), async () => {
        throw new Error('offline')
      }),
    )
    expect(r.code).toBe(1)
    expect(r.output).toContain('FAIL slack: unreachable: offline')
  })
  it('bad config fails closed', async () => {
    const r = await run(['doctor'], deps({}))
    expect(r.code).toBe(1)
    expect(r.output).toContain('FAIL config')
  })
  it('migrationsCurrent is read-only and detects a current schema', () => {
    const db = openDb(':memory:')
    runAllowlistMigration(db)
    new SqliteInputStore(db)
    runMigrations(db)
    expect(migrationsCurrent(db).ok).toBe(true)
  })
})

describe('agent status', () => {
  it('reads usage, limits and current blocks across Rome midnight without writing', async () => {
    const now = new Date('2026-03-10T22:59:59Z')
    const path = tmpDb(db => {
      const budget = createBudget({ db, now: () => now })
      setTariff(db, 'm', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
      setLimit(db, 'run', 15)
      setLimit(db, 'job', 40)
      setLimit(db, 'day', 60)
      const scope = { runId: 'r1', jobId: 'j1', model: 'm' }
      budget.record({ ...scope, inputTokens: 13, outputTokens: 0 })
      budget.record({ ...scope, runId: 'r2', inputTokens: 7, outputTokens: 0 })
      budget.record({ ...scope, runId: 'r3', jobId: 'j2', inputTokens: 9, outputTokens: 0 })
      budget.check({ ...scope, promptTokens: 3, maxOutputTokens: 0 })
    })
    const before = readFileSync(path)
    const options = deps(envFor(path))
    const today = await run(['status'], { ...options, now })
    const tomorrow = await run(['status'], { ...options, now: new Date('2026-03-10T23:00:00Z') })
    expect(readFileSync(path).equals(before)).toBe(true)
    expect(today.code).toBe(0)
    expect(today.output).toMatch(/run.*r1.*\b13\b.*\b15\b/)
    expect(today.output).toMatch(/job.*j1.*\b20\b.*\b40\b/)
    expect(today.output).toMatch(/day.*2026-03-10.*\b29\b.*\b60\b/)
    expect(today.output).toMatch(/micro-dollars|µUSD/i)
    expect(today.output).toContain('run budget limit would be exceeded')
    expect(tomorrow.code).toBe(0)
    expect(tomorrow.output).toMatch(/day.*2026-03-11.*\b0\b.*\b60\b/)
    expect(tomorrow.output).not.toContain('2026-03-10')
    expect(tomorrow.output).not.toContain('run budget limit would be exceeded')
  })
  it('missing read-models degrade to "not available" and exit 0', async () => {
    const r = await run(['status'], deps(envFor(tmpDb()), okFetch))
    expect(r.code).toBe(0)
    expect(r.output).toContain('queue depth: 0')
    expect(r.output).toContain('active runs: not available')
    expect(r.output).toContain('budget consumed: not available')
    expect(r.output).toContain('last backup age: not available')
    expect(r.output).toContain('uncertain operations: 0')
  })
  it('prints seeded values', async () => {
    const path = tmpDb(db => {
      db.exec(
        `INSERT INTO inputs (team_id, channel_id, event_id, thread_ts, text) VALUES ('T','C','e1','1','hi')`,
      )
      db.exec(
        `CREATE TABLE runs (id INTEGER PRIMARY KEY, status TEXT NOT NULL, cost_usd REAL NOT NULL)`,
      )
      db.exec(
        `INSERT INTO runs (status, cost_usd) VALUES ('running', 1.5), ('blocked', 2), ('done', 0.25)`,
      )
      db.exec(`INSERT INTO operations (run_id, type, status) VALUES ('r','save','uncertain')`)
      db.exec(`CREATE TABLE backups (created_at TEXT NOT NULL)`)
      db.exec(`INSERT INTO backups (created_at) VALUES ('2026-01-01 00:00:00')`)
    })
    const r = await run(['status'], {
      ...deps(envFor(path)),
      now: new Date('2026-01-01T00:30:00Z'),
    })
    expect(r.output).toBe(
      [
        'queue depth: 1',
        'active runs: 1',
        'blocked runs: 1',
        'uncertain operations: 1',
        'budget consumed: $3.75',
        'last backup age: 30 min',
        'Pilot KPIs',
        'Jobs completed: 0 (target >=15)',
        'Distinct repository skills: 0 (target >=3)',
        'Triage rate: n=0 (target >=30%)',
        'Collaborative refinements: 0 (target >=5)',
        'First reaction p95: n=0 (target <=3 s)',
        'First progress p95: n=0 (target <=15 s)',
        'Job-start-ready p95: n=0 (target <=60 s)',
      ].join('\n'),
    )
  })
  it('missing DB or config is reported with non-zero exit', async () => {
    expect((await run(['status'], deps(envFor('/nonexistent/x.db')))).code).toBe(1)
    expect((await run(['status'], deps({}))).code).toBe(1)
  })
})
