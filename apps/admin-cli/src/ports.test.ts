import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { StorageError } from '@learnn/shared'
import { openDb, runIntegrityMigrations } from '@learnn/storage-sqlite'
import { fakeDynamo } from './__tests__/fake-dynamo.js'
import { dynamoFailure } from './bootstrap.js'
import { openStore } from './ports.js'

function sqliteFile() {
  const dir = mkdtempSync(join(tmpdir(), 'agent-store-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'service.db')
  const db = openDb(path)
  runIntegrityMigrations(db)
  db.close()
  return path
}

const dynamo = (endpoint: string) => ({
  STORAGE: 'dynamodb',
  DYNAMODB_TABLE: 'ops-table',
  DYNAMODB_ENDPOINT: endpoint,
  SLACK_BOT_TOKEN: 'xoxb-secret',
  LINEAR_KEY: 'lin-secret',
})

describe('openStore', () => {
  it.each([
    ['unset', {}],
    ['sqlite', { STORAGE: 'sqlite' }],
  ])('STORAGE %s opens DB_PATH', async (_, env) => {
    const { value: store, check } = await openStore({ ...env, DB_PATH: sqliteFile() })
    expect(check.ok).toBe(true)
    expect(await store?.integrity.uncertainCount()).toEqual({ available: true, value: 0 })
    store?.close()
  })

  it('reports a missing SQLite file without creating it', async () => {
    const path = join(tmpdir(), 'agent-store-absent', 'service.db')
    const { value, check } = await openStore({ DB_PATH: path })
    expect(value).toBeUndefined()
    expect(check).toMatchObject({ ok: false, detail: expect.stringContaining('cannot open') })
  })

  it('STORAGE dynamodb opens the table and only describes it', async () => {
    const { endpoint, calls } = await fakeDynamo({})
    const { value: store, check } = await openStore(dynamo(endpoint))
    expect(check.ok).toBe(true)
    expect(calls).toEqual(['DescribeTable'])
    expect(await store?.integrity.uncertainCount()).toEqual({ available: true, value: 0 })
    store?.close()
  })

  it('names the missing table variable', async () => {
    const { value, check } = await openStore({ STORAGE: 'dynamodb', DB_PATH: sqliteFile() })
    expect(value).toBeUndefined()
    expect(check).toMatchObject({ ok: false, detail: expect.stringContaining('DYNAMODB_TABLE') })
  })

  it('refuses an unknown STORAGE without repeating it', async () => {
    const { value, check } = await openStore({ STORAGE: 'redis', DB_PATH: sqliteFile() })
    expect(value).toBeUndefined()
    expect(check.ok).toBe(false)
    expect(check.detail).toContain('STORAGE must be "sqlite" or "dynamodb"')
    expect(check.detail).not.toContain('redis')
  })

  it.each([
    ['a missing table', 'ResourceNotFoundException', /DYNAMODB_TABLE.*does not exist/],
    ['denied access', 'AccessDeniedException', /credentials.*AccessDeniedException/],
  ])('names %s and prints no value of the environment', async (_, type, detail) => {
    const message = 'arn:aws:iam::123456789012:user/op on ops-table with lin-secret'
    const { endpoint, calls } = await fakeDynamo({ DescribeTable: { type, message } })
    const { value, check } = await openStore(dynamo(endpoint))
    expect(value).toBeUndefined()
    expect(check).toMatchObject({ ok: false, detail: expect.stringMatching(detail) })
    expect(check.detail).not.toMatch(/secret|ops-table|123456789012|127\.0\.0\.1/)
    expect(calls).toEqual(['DescribeTable'])
  })
})

describe('dynamoFailure', () => {
  const named = (name: string) => Object.assign(new Error('lin-secret'), { name })

  it.each(['CredentialsProviderError', 'ExpiredTokenException', 'UnrecognizedClientException'])(
    'reads %s as a credentials problem',
    name => {
      expect(dynamoFailure(named(name))).toMatchObject({
        ok: false,
        detail: expect.stringMatching(new RegExp(`credentials.*${name}`)),
      })
    },
  )

  it('looks behind the error of the storage adapter', () => {
    const cause = named('AccessDeniedException')
    expect(dynamoFailure(new StorageError('lin-secret', { cause })).detail).toMatch(
      /credentials.*AccessDeniedException/,
    )
  })

  it('never repeats the text of an unknown failure', () => {
    const { ok, detail } = dynamoFailure(named('TimeoutError'))
    expect(ok).toBe(false)
    expect(detail).toContain('TimeoutError')
    expect(detail).not.toContain('secret')
  })
})
