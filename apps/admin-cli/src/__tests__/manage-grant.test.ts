import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { authorize, isAdmin } from '@learnn/collaboration'
import { run } from '../index.js'
import type { Fetch } from '../probes.js'
import { openDb, runAllowlistMigration, SqliteAllowlistStore } from '@learnn/storage-sqlite'

const user = { ok: true, team_id: 'T1', user_id: 'U1' }
const bot = { ok: true, team_id: 'T1', user_id: 'U9', bot_id: 'B9' }
const add = ['allowlist', 'add', 'C1', 'U3']

function slack(operator: unknown = user, app: unknown = bot): Fetch {
  return async (url, init) => {
    if (
      url !== 'https://slack.com/api/auth.test' ||
      !init ||
      !('method' in init) ||
      init.method !== 'POST'
    )
      throw new Error('expected POST auth.test')
    const auth = new Headers(init.headers).get('authorization')
    if (auth === 'Bearer xoxp-secret') return { status: 200, json: async () => operator }
    if (auth === 'Bearer xoxb-secret') return { status: 200, json: async () => app }
    throw new Error('unexpected bearer token')
  }
}

async function setup(fetch = slack()) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-grants-'))
  const path = join(dir, 'service.db')
  const db = openDb(path)
  onTestFinished(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  runAllowlistMigration(db)
  const store = new SqliteAllowlistStore(db)
  await store.add('C1', 'U1', 'admin')
  await store.add('C1', 'U2', 'allowlist')
  const env: NodeJS.ProcessEnv = {
    DB_PATH: path,
    SLACK_USER_TOKEN: 'xoxp-secret',
    SLACK_BOT_TOKEN: 'xoxb-secret',
  }
  return { store, dir, deps: { env, fetch } }
}

async function expectDenied({ store, deps }: ReturnType<typeof setup>) {
  const result = await run(add, deps)
  expect(result.code).toBe(1)
  expect(result.output).not.toContain('secret')
  expect(await authorize(store, 'C1', 'U3')).toBe(false)
}

describe('agent channel grants', () => {
  it.each(['allowlist', 'admin'])('applies %s changes to the running service', async grant => {
    const { store, deps } = await setup()
    expect(await authorize(store, 'C1', 'W3')).toBe(false)

    const added = await run([grant, 'add', 'C1', 'W3'], deps)
    expect(added.code).toBe(0)
    expect(added.output).not.toContain('secret')
    expect(await authorize(store, 'C1', 'W3')).toBe(true)
    expect(await isAdmin(store, 'C1', 'W3')).toBe(grant === 'admin')
    expect(await authorize(store, 'C2', 'W3')).toBe(false)

    const removed = await run([grant, 'remove', 'C1', 'W3'], deps)
    expect(removed.code).toBe(0)
    expect(removed.output).not.toContain('secret')
    expect(await authorize(store, 'C1', 'W3')).toBe(false)
  })

  it('refuses a member claiming the admin identity without changing ordinary access', async () => {
    const { store, deps } = await setup(slack({ ...user, user_id: 'U2', user: 'U1' }))
    deps.env['SLACK_USER_ID'] = 'U1'
    deps.env['LEARNN_TAG_ADMINS'] = 'U2'
    const before = await store.list('C1')
    const result = await run(['admin', 'remove', 'C1', 'U1'], deps)
    expect(result.code).toBe(1)
    expect(result.output).toMatch(/admin/i)
    expect(result.output).not.toContain('secret')
    expect(await store.list('C1')).toEqual(before)
    expect(await authorize(store, 'C1', 'U2')).toBe(true)
  })

  it('refuses an admin of another channel', async () => {
    const { store, deps } = await setup()
    const result = await run(['allowlist', 'add', 'C2', 'U3'], deps)
    expect(result.code).toBe(1)
    expect(result.output).toMatch(/admin/i)
    expect(await store.list('C2')).toEqual([])
  })

  it.each([
    ['rejected user token', { ...user, ok: false, error: 'xoxp-secret' }, bot],
    ['missing user ID', { ok: true, team_id: 'T1', user: 'U1' }, bot],
    ['malformed user ID', { ...user, user_id: 'alice' }, bot],
    ['bot operator', { ...user, bot_id: 'B1' }, bot],
    ['different workspace', { ...user, team_id: 'T2' }, bot],
    ['missing workspace', { ...user, team_id: '' }, { ...bot, team_id: '' }],
    ['rejected bot token', user, { ...bot, ok: false, error: 'xoxb-secret' }],
  ] as const)('fails closed on %s', async (_, operator, app) => {
    const ctx = await setup(slack(operator, app))
    await ctx.store.add('C1', 'alice', 'admin')
    await expectDenied(ctx)
  })

  it('does not echo credentials from a failed request', async () => {
    const ctx = await setup(async () => {
      throw new Error('failed with xoxp-secret')
    })
    await expectDenied(ctx)
  })

  it.each(['SLACK_USER_TOKEN', 'SLACK_BOT_TOKEN', 'DB_PATH'])('requires %s', async key => {
    const ctx = await setup()
    delete ctx.deps.env[key]
    await expectDenied(ctx)
  })

  it('does not create a missing database', async () => {
    const ctx = await setup()
    const path = join(ctx.dir, 'absent.db')
    ctx.deps.env['DB_PATH'] = path
    await expectDenied(ctx)
    expect(existsSync(path)).toBe(false)
  })

  it.each([
    ['admin', 'add', 'C1'],
    ['admin', 'add', 'C1', 'alice'],
    ['allowlist', 'add', '#general', 'U3'],
    ['allowlist', 'grant', 'C1', 'U3'],
    [...add, 'U1'],
  ])('rejects malformed arguments for %s %s %s %s', async (...args) => {
    const { store, deps } = await setup()
    const before = await store.list('C1')
    const result = await run(args, deps)
    expect(result.code).toBe(2)
    expect(result.output).toContain('usage: agent')
    expect(await store.list('C1')).toEqual(before)
  })
})
