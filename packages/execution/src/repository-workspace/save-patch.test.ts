import { createHash } from 'node:crypto'
import { InMemoryObjectStore } from '@learnn/integrity'
import {
  executionStore,
  integrityStore,
  openTestDb,
  runIntegrityMigrations,
} from '@learnn/storage-sqlite'
import { assert, expect, it, vi } from 'vitest'

const now = Date.UTC(2026, 11, 25, 12)
const source = { teamId: 'T1', channelId: 'C1', repo: 'org/app', baseCommit: 'a'.repeat(40) }
const input = { ...source, runId: 'run1', patch: 'diff --git a/file b/file\n' }

async function setup() {
  const { savePatch } = await import('./save-patch.js')
  const db = openTestDb()
  runIntegrityMigrations(db)
  const integrity = integrityStore(db)
  const { patches } = executionStore(db)
  const store = new InMemoryObjectStore()
  const deps = { integrity, patches, store, retentionDays: 7, maxBytes: 512, now: () => now }
  const operations = async () => (await integrity.runOperations(input.runId)).recorded
  const records = () => db.prepare('SELECT name FROM patches').all()
  return { db, deps, operations, records, savePatch }
}

it('leaves no record, object or operation for an unchanged workspace', async () => {
  const { deps, operations, records, savePatch } = await setup()
  expect(await savePatch(deps, { ...input, patch: null })).toEqual({ status: 'unchanged' })
  expect(await operations()).toEqual([])
  expect(deps.store.objects.size).toBe(0)
  expect(records()).toEqual([])
})

it('logs before PUT, verifies the bytes, then publishes a recoverable name and expiry', async () => {
  const { deps, operations, records, savePatch } = await setup()
  const { store, patches } = deps
  const events: unknown[] = []
  const observed = {
    async put(key: string, body: string) {
      events.push(['put', await operations()])
      await store.put(key, body)
    },
    async get(key: string) {
      events.push(['get', key, records()])
      return store.get(key)
    },
  }
  const saved = await savePatch({ ...deps, store: observed }, input)
  assert(saved.status === 'saved')
  expect(saved.name).toMatch(/^app-20261225-[a-zA-Z0-9-]+$/)
  expect(saved.expiresAt).toBe(now + 7 * 86_400_000)
  const record = await patches.get(source.teamId, source.channelId, saved.name)
  assert.isDefined(record)
  expect(record).toEqual({
    ...source,
    name: saved.name,
    expiresAt: saved.expiresAt,
    objectKey: expect.stringMatching(/^patches\//),
    hash: createHash('sha256').update(input.patch).digest('hex'),
  })
  expect(record.objectKey).not.toContain(saved.name)
  expect([...store.objects]).toEqual([[record.objectKey, input.patch]])
  expect(events).toEqual([
    ['put', [expect.objectContaining({ status: 'uncertain' })]],
    ['get', record.objectKey, []],
  ])
  expect(await operations()).toEqual([expect.objectContaining({ status: 'verified' })])
})

it('separates names and objects for saves in the same channel at the same instant', async () => {
  const { deps, records, savePatch } = await setup()
  const results = await Promise.all([savePatch(deps, input), savePatch(deps, input)])
  expect(results.map(r => r.status)).toEqual(['saved', 'saved'])
  expect(records()).toHaveLength(2)
  expect(deps.store.objects.size).toBe(2)
})

it('caps UTF-8 bytes before writing and accepts the exact limit', async () => {
  const { deps, records, savePatch } = await setup()
  const small = { ...deps, maxBytes: 2 }
  expect(await savePatch(small, { ...input, patch: 'éx' })).toMatchObject({ status: 'failed' })
  expect(deps.store.objects.size).toBe(0)
  expect(records()).toEqual([])
  expect(await savePatch(small, { ...input, patch: 'é' })).toMatchObject({ status: 'saved' })
})

it.each(['corrupt object', 'missing object', 'metadata failure'])(
  'fails closed on %s',
  async fault => {
    const { db, deps, operations, records, savePatch } = await setup()
    if (fault === 'metadata failure') {
      db.exec(
        "CREATE TRIGGER refuse BEFORE INSERT ON patches BEGIN SELECT RAISE(ABORT, 'full'); END",
      )
    } else {
      deps.store.get = async () =>
        fault === 'corrupt object' ? 'X' + input.patch.slice(1) : undefined
    }
    expect(await savePatch(deps, input)).toMatchObject({ status: 'failed' })
    expect(records()).toEqual([])
    expect(await operations()).toEqual([expect.objectContaining({ status: 'failed' })])
  },
)

it('retries acknowledgment after verified metadata without losing the saved name', async () => {
  const { deps, operations, records, savePatch } = await setup()
  const acknowledge = vi.spyOn(deps.integrity, 'setOperationStatus')
  acknowledge.mockRejectedValueOnce(new Error('ledger temporarily failed'))
  const result = await savePatch(deps, input)
  expect(result.status).toBe('saved')
  expect(records()).toHaveLength(1)
  expect(deps.store.objects.size).toBe(1)
  expect(await operations()).toEqual([expect.objectContaining({ status: 'verified' })])
})
