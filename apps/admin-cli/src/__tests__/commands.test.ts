import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { testTempDir } from './temp-dir.js'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Admission } from '@learnn/session'
import { RunTracker } from '@learnn/execution'

import { createBudget, getLimits, getTariff, setLimit, setTariff } from '@learnn/session'
import { sessionStore, runAllowlistMigration, SqliteInputStore } from '@learnn/storage-sqlite'
import { exitCode, renderChecks } from '../render.js'
import { run } from '../index.js'
import { operationConnectors } from '../op/connectors.js'
import { migrationsCurrent } from '../bootstrap.js'
import type { Deps, Fetch } from '../probes.js'
import { openDb, runMigrations, runIntegrityMigrations } from '@learnn/storage-sqlite'

const okFetch: Fetch = async url => ({
  status: 200,
  json: async () => ({ ok: true, url }),
})

const tmpDb = (setup?: (db: ReturnType<typeof openDb>) => void): string => {
  const path = join(testTempDir('agent-'), 'app.db')
  const db = openDb(path)
  try {
    runAllowlistMigration(db)
    new SqliteInputStore(db)
    runIntegrityMigrations(db)
    setup?.(db)
  } finally {
    db.close()
  }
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
  FOO_TAG_CHANNEL_ID: 'C1',
  FOO_TAG_REPO: 'org/repo',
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
    const limits = await getLimits(sessionStore(db)).finally(() => db.close())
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
    const tariff = await getTariff(sessionStore(db), 'm').finally(() => db.close())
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
    const badRepo = await run(['init'], deps(envFor(tmpDb(), { FOO_TAG_REPO: 'norepo' })))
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
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const appEnv = { GITHUB_APP_ID: '123', GITHUB_APP_PRIVATE_KEY: privateKey }
  const appToken = 'ghs_test_doctor_token'
  const installUrl = 'https://github.com/apps/learnn-test/installations/new'
  const bindings = JSON.stringify([
    { channelId: 'C1', repo: 'org/repo', allowlist: [], admins: [] },
    { channelId: 'C2', repo: 'org/other', allowlist: [], admins: [] },
    { channelId: 'C3', repo: 'org/repo', allowlist: [], admins: [] },
  ])

  function appFetch(installationStatus = 200): typeof globalThis.fetch {
    return async (input, init) => {
      const request = new Request(input, init)
      const { pathname } = new URL(request.url)
      if (request.method === 'GET' && pathname === '/repos/org/other/installation') {
        return Response.json(
          { id: 17, message: 'raw-github-error' },
          { status: installationStatus },
        )
      }
      if (request.method === 'GET' && pathname === '/repos/org/repo/installation') {
        return Response.json({ id: 17 })
      }
      if (request.method === 'GET' && pathname === '/app') {
        return Response.json({ slug: 'learnn-test' })
      }
      if (request.method === 'POST' && pathname === '/app/installations/17/access_tokens') {
        const { permissions } = (await request.json()) as { permissions: object }
        return Response.json(
          {
            token: appToken,
            expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
            permissions,
          },
          { status: 201 },
        )
      }
      throw new Error(`Unexpected fake GitHub request ${request.method} ${pathname}`)
    }
  }

  it('reports one passing App line per bound repository without a legacy token', async () => {
    const options = {
      ...deps(envFor(tmpDb(), { ...appEnv, FOO_TAG_CHANNELS: bindings, GITHUB_TOKEN: undefined })),
      githubFetch: appFetch(),
    }
    const r = await run(['doctor'], options)
    const lines = r.output.split('\n').filter(line => line.includes(' connectors'))
    for (const repo of ['org/repo', 'org/other']) {
      const matching = lines.filter(line => line.includes(repo))
      expect(matching).toEqual([expect.stringMatching(/^PASS .*\bapp\b/i)])
    }
    expect(r.output).not.toContain(appToken)
    expect(r.code).toBe(0)
  })

  it('reports the installation remedy alongside passing App access for another repository', async () => {
    const options = {
      ...deps(envFor(tmpDb(), { ...appEnv, FOO_TAG_CHANNELS: bindings })),
      githubFetch: appFetch(404),
    }
    const r = await run(['doctor'], options)
    const lines = r.output.split('\n').filter(line => line.includes(' connectors'))
    const missing = lines.filter(line => line.includes('org/other'))
    expect(missing).toEqual([expect.stringMatching(/^FAIL .*not[- ]installed/i)])
    expect(missing[0]).toContain(installUrl)
    expect(lines.filter(line => line.includes('org/repo'))).toEqual([
      expect.stringMatching(/^PASS .*\bapp\b/i),
    ])
    expect(r.code).toBe(1)
  })

  it('R179-11 passes App mode without a bound repository', async () => {
    const options = {
      ...deps(envFor(tmpDb(), { ...appEnv, FOO_TAG_CHANNELS: '[{"channelId":"C1"}]' })),
      githubFetch: appFetch(),
    }
    const r = await run(['doctor'], options)
    expect(r.output).toContain('C1 -> (no repository)')
    expect(r.output).toMatch(/^PASS .*connectors.*no repositories bound/m)
    expect(r.code).toBe(0)
  })

  it('R179-02 reports missing Issues write even when App reads succeed', async () => {
    const readOnly = appFetch()
    const options = {
      ...deps(envFor(tmpDb(), appEnv)),
      githubFetch: (async (input, init) => {
        if (new URL(String(input)).pathname === '/repos/org/repo/installation') {
          return Response.json({ id: 17, permissions: { contents: 'read', issues: 'read' } })
        }
        return readOnly(input, init)
      }) satisfies typeof globalThis.fetch,
    }
    const result = await run(['doctor'], options)
    expect(result.output).toMatch(/FAIL connectors org\/repo: .*Issues write/i)
    expect(result.output).toContain(installUrl)
    expect(result.code).toBe(1)
  })

  it('R179-06 checks other bindings while the first GitHub reply is stalled', async () => {
    const { promise: stalled, resolve: release } = Promise.withResolvers<Response>()
    const { promise: firstStarted, resolve: started } = Promise.withResolvers<void>()
    const app = appFetch()
    const visited: string[] = []
    const result = run(['doctor'], {
      ...deps(envFor(tmpDb(), { ...appEnv, FOO_TAG_CHANNELS: bindings })),
      githubFetch: async (input, init) => {
        const path = new URL(String(input)).pathname
        visited.push(path)
        if (path === '/repos/org/repo/installation') {
          started()
          return stalled
        }
        return app(input, init)
      },
    })
    await firstStarted
    try {
      await vi.waitFor(() => expect(visited).toContain('/repos/org/other/installation'), {
        timeout: 500,
      })
    } finally {
      release(Response.json({}, { status: 404 }))
      await result
    }
    expect((await result).output).toMatch(/PASS connectors org\/other: GitHub App access confirmed/)
  })

  it('names the App credential variables on rejected authentication without printing secrets', async () => {
    const options = {
      ...deps(envFor(tmpDb(), { ...appEnv, FOO_TAG_REPO: 'org/other' })),
      githubFetch: appFetch(401),
    }
    const r = await run(['doctor'], options)
    const [failure] = r.output.split('\n').filter(line => line.startsWith('FAIL'))
    expect(failure).toContain('org/other')
    expect(failure).toMatch(/GITHUB_APP_ID|GITHUB_APP_PRIVATE_KEY/)
    expect(r.output).not.toMatch(/PRIVATE KEY|raw-github-error|ghp-secret|GITHUB_TOKEN not set/)
    expect(r.code).toBe(1)
  })

  it('preserves the legacy repository probe and missing token remedy', async () => {
    const fetch = vi.fn(okFetch)
    const r = await run(['doctor'], deps(envFor(tmpDb()), fetch))
    expect(r.output).toContain('PASS connectors: github reads org/repo')
    expect(fetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/org/repo',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer ghp-secret' }),
      }),
    )
    expect(r.code).toBe(0)

    const missing = await run(['doctor'], deps(envFor(tmpDb(), { GITHUB_TOKEN: undefined })))
    expect(missing.output).toContain('FAIL connectors: GITHUB_TOKEN not set')
    expect(missing.code).toBe(1)
  })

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
    try {
      runAllowlistMigration(db)
      new SqliteInputStore(db)
      runMigrations(db)
      expect(migrationsCurrent(db).ok).toBe(true)
    } finally {
      db.close()
    }
  })
})

describe.each(['init', 'doctor'])('agent %s with chat-only channels', command => {
  it('passes without a GitHub token and lists the channel', async () => {
    const env = envFor(tmpDb(), {
      FOO_TAG_CHANNELS: JSON.stringify([{ channelId: 'CCHAT' }]),
      GITHUB_TOKEN: undefined,
    })
    const fetch = vi.fn(okFetch)

    const result = await run([command], deps(env, fetch))

    expect.soft(result.code, result.output).toBe(0)
    expect.soft(result.output).toContain('CCHAT -> (no repository)')
    expect(fetch.mock.calls.map(([url]) => url)).not.toContainEqual(
      expect.stringContaining('api.github.com'),
    )
  })

  it('lists both channels and probes only the bound repository', async () => {
    const env = envFor(tmpDb(), {
      FOO_TAG_CHANNELS: JSON.stringify([
        { channelId: 'CCHAT' },
        { channelId: 'C1', repo: 'org/repo' },
      ]),
    })
    const fetch = vi.fn(okFetch)

    const result = await run([command], deps(env, fetch))

    expect.soft(result.code, result.output).toBe(0)
    expect.soft(result.output).toContain('CCHAT -> (no repository)')
    expect.soft(result.output).toContain('C1 -> org/repo')
    expect(
      fetch.mock.calls.map(([url]) => url).filter(url => url.includes('api.github.com')),
    ).toEqual(['https://api.github.com/repos/org/repo'])
  })
})

describe('agent status', () => {
  it('reads usage, limits and current blocks across Rome midnight without writing', async () => {
    const now = new Date('2026-03-10T22:59:59Z')
    const path = tmpDb()
    {
      const db = openDb(path)
      try {
        const store = sessionStore(db)
        const budget = createBudget({ store, now: () => now })
        await setTariff(store, 'm', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
        await setLimit(store, 'run', 15)
        await setLimit(store, 'job', 40)
        await setLimit(store, 'day', 60)
        await store.setProviderCap('anthropic', 90)
        const scope = { runId: 'r1', jobId: 'j1', model: 'm', provider: 'anthropic' }
        await budget.record({ ...scope, inputTokens: 13, outputTokens: 0 })
        await budget.record({ ...scope, runId: 'r2', inputTokens: 7, outputTokens: 0 })
        await budget.record({ ...scope, runId: 'r3', jobId: 'j2', inputTokens: 9, outputTokens: 0 })
        await budget.check({ ...scope, promptTokens: 3, maxOutputTokens: 0 })
        await budget.record({ ...scope, provider: 'openai', inputTokens: 0, outputTokens: 0 })
      } finally {
        db.close()
      }
    }
    const before = readFileSync(path)
    const options = deps(envFor(path))
    const today = await run(['status'], { ...options, now })
    const tomorrow = await run(['status'], { ...options, now: new Date('2026-03-10T23:00:00Z') })
    expect(readFileSync(path).equals(before)).toBe(true)
    expect(today.code).toBe(0)
    expect(today.output).toMatch(/run.*r1.*\b13\b.*\b15\b/)
    expect(today.output).toMatch(/job.*j1.*\b20\b.*\b40\b/)
    expect(today.output).toMatch(/day.*2026-03-10.*\b29\b.*\b60\b/)
    expect(today.output).toContain('month 2026-03 anthropic: 29 / 90')
    expect(today.output).toContain('month 2026-03 openai: 0 / unlimited')
    expect(today.output).toMatch(/micro-dollars|µUSD/i)
    expect(today.output).toContain('run budget limit would be exceeded')
    expect(tomorrow.code).toBe(0)
    expect(tomorrow.output).toMatch(/day.*2026-03-11.*\b0\b.*\b60\b/)
    expect(tomorrow.output).not.toContain('2026-03-10')
    expect(tomorrow.output).not.toContain('run budget limit would be exceeded')
  })
  it('missing read-models degrade to "not available" and exit 0', async () => {
    const path = tmpDb(db => db.exec('DROP TABLE admission_status'))
    const r = await run(['status'], deps(envFor(path), okFetch))
    expect(r.code).toBe(0)
    expect(r.output).toContain('queue depth: 0')
    expect(r.output).toContain('active runs: not available')
    expect(r.output).toContain('budget consumed: not available')
    expect(r.output).toContain('last backup age: not available')
    expect(r.output).toContain('uncertain operations: 0')
  })
  it('lists App refusals whose delivery is unconfirmed', async () => {
    const path = tmpDb()
    const db = openDb(path)
    try {
      const inputs = new SqliteInputStore(db)
      const key = { teamId: 'T', channelId: 'C', eventId: 'e1' }
      await inputs.register({
        ...key,
        threadTs: '1.0',
        text: 'private request',
        authorId: 'U',
        eventTs: '1.0',
        messageTs: '1.0',
      })
      await inputs.rejectWithRepositoryNotice(key, 'denied')
      await inputs.claimRepositoryNotice(key, 'claim')
    } finally {
      db.close()
    }
    const { output, code } = await run(['status'], deps(envFor(path), okFetch))
    expect(code).toBe(0)
    expect(output).toContain('uncertain App refusals: 1')
    expect(output).toMatch(/• channel C, thread 1\.0, event e1, claimed \d{4}-\d\d-\d\dT/)
    expect(output).not.toContain('private request')
  })
  it('suggests no link for an uncertain Connector write without a lookup', async () => {
    const path = tmpDb(db => {
      db.exec(
        `INSERT INTO operations (run_id, type, status) VALUES ('r','github.issue_write','uncertain')`,
      )
    })
    const github = { id: 'github', preset: 'github', keyRef: 'K', enabledWrites: ['issue_write'] }
    const env = envFor(path, { FOO_TAG_CONNECTORS: JSON.stringify([github]) })
    const connectors = operationConnectors(env, okFetch)
    const { output } = await run(['status'], { ...deps(env), connectors })
    expect(output).toContain('• #1 `github.issue_write` — no lookup: check by hand')
  })

  it('prints seeded values', async () => {
    const path = tmpDb(db => {
      db.exec('DROP TABLE admission_status') // legacy runs read-model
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
        'queued runs: 0',
        'blocked runs: 1',
        'uncertain operations: 1',
        ':warning: 1 uncertain operation — outcome unknown, not repeated automatically:',
        '• #1 `save` — `agent op 1 link <external-ref>` (no idempotency key: link only)',
        'uncertain App refusals: 0',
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
  it('prints the queued run count from the admission queue (AC-6)', async () => {
    const path = tmpDb(db => {
      db.exec(
        `INSERT INTO queued_jobs (job_ref, payload) VALUES ('a','{}'), ('b','{}'), ('c','{}')`,
      )
    })
    const r = await run(['status'], deps(envFor(path), okFetch))
    expect(r.output).toContain('queued runs: 3')
  })
  it('reports zero active and queued skill runs on a fresh migrated database', async () => {
    const result = await run(['status'], deps(envFor(tmpDb())))
    expect(result.output.split('\n')).toEqual(
      expect.arrayContaining(['active runs: 0', 'queued runs: 0']),
    )
  })
  it('reads active skill slots and queued jobs throughout admission on a migrated database', async () => {
    const path = tmpDb()
    const db = openDb(path)
    const holds = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
    const tracker = new RunTracker()
    const admission = new Admission({
      store: sessionStore(db),
      tracker,
      cap: 1,
      limits: { minDiskBytes: 1, minMemoryBytes: 1 },
      resources: () => ({ freeDiskBytes: 2, freeMemoryBytes: 2 }),
      start: ({ ref }) => {
        const hold = Promise.withResolvers<void>()
        holds.set(ref, hold)
        return hold.promise
      },
    })
    const check = async (active: number, queued: number) => {
      const result = await run(['status'], deps(envFor(path)))
      expect(result.code).toBe(0)
      expect(result.output.split('\n')).toEqual(
        expect.arrayContaining([`active runs: ${active}`, `queued runs: ${queued}`]),
      )
    }
    try {
      await admission.submit({ ref: 'coordinator', kind: 'coordinator', payload: {} })
      const first = await admission.submit({ ref: 'first', kind: 'skill', payload: {} })
      if (first.kind !== 'started') throw new Error('expected immediate start')
      expect((await admission.submit({ ref: 'next', kind: 'skill', payload: {} })).kind).toBe(
        'queued',
      )
      await check(1, 1)
      holds.get('first')!.resolve()
      await first.done
      await check(1, 0)
      holds.get('next')!.reject(new Error('executor failed'))
      await new Promise(resolve => setImmediate(resolve))
      await check(0, 0)
      holds.get('coordinator')!.resolve()
      await new Promise(resolve => setImmediate(resolve))
    } finally {
      db.close()
    }
  })
  it.each([false, true])(
    'r1-4 recovers status and slots after a writer lock (backlog %s)',
    async backlog => {
      // Two connections to the CLI database are needed to reproduce SQLITE_BUSY.
      const path = tmpDb()
      const db = openDb(path)
      const writer = openDb(path)
      db.pragma('busy_timeout = 0')
      const finish = Promise.withResolvers<void>()
      const tracker = new RunTracker()
      const starts: string[] = []
      const admission = new Admission({
        store: sessionStore(db),
        tracker,
        limits: { minDiskBytes: 0, minMemoryBytes: 0 },
        resources: () => ({ freeDiskBytes: 1, freeMemoryBytes: 1 }),
        start: ({ ref }) => {
          starts.push(ref)
          return finish.promise
        },
      })
      vi.useFakeTimers()
      try {
        const submit = (ref: string) => admission.submit({ ref, kind: 'skill', payload: {} })
        const runs = await Promise.all(['A', 'B', 'C', 'D'].map(submit))
        if (backlog) expect((await submit('E')).kind).toBe('queued')
        writer.exec('BEGIN IMMEDIATE')
        finish.resolve()
        const results = await Promise.allSettled(runs.map(r => r.kind === 'started' && r.done))
        expect(results.map(r => r.status)).toEqual(Array(4).fill('fulfilled'))
        await vi.advanceTimersByTimeAsync(500)
        expect(tracker.counts().skill).toBe(0)
        expect(starts).toHaveLength(4)
        writer.exec('ROLLBACK')
        await vi.advanceTimersByTimeAsync(2000)
        expect(starts).toEqual(backlog ? ['A', 'B', 'C', 'D', 'E'] : ['A', 'B', 'C', 'D'])
        const status = await run(['status'], deps(envFor(path)))
        expect(status.output.split('\n')).toEqual(
          expect.arrayContaining(['active runs: 0', 'queued runs: 0']),
        )
      } finally {
        vi.useRealTimers()
        writer.close()
        db.close()
      }
    },
  )
  it('missing DB or config is reported with non-zero exit', async () => {
    expect((await run(['status'], deps(envFor('/nonexistent/x.db')))).code).toBe(1)
    expect((await run(['status'], deps({}))).code).toBe(1)
  })
})
