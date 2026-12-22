import { describe, it, expect } from 'vitest'
import { linearIssueProxy } from '@learnn/connectors'
import { FakeLinear } from '@learnn/connectors/test-utils'

import { writeRefinedLinearIssue } from '../refinement/write-linear-issue.js'
import { openTestDb, runIntegrityMigrations, integrityStore } from '@learnn/storage-sqlite'

function setup() {
  const db = openTestDb()
  runIntegrityMigrations(db)
  const linear = new FakeLinear()
  const writeApi = linearIssueProxy('ENG', 'k', linear.fetch)
  const ops = () => db.prepare(`SELECT type, status, detail FROM operations ORDER BY id`).all()
  return { db, linear, writeApi, ops }
}
const update = { kind: 'update', identifier: 'ENG-1' } as const
const req = (extra = {}) => ({
  runId: 'r1',
  team: 'ENG',
  target: update,
  refinedBody: 'refined',
  title: 'T',
  ...extra,
})

describe('writeRefinedLinearIssue', () => {
  it('writes the operations row before the mutation, then verifies it', async () => {
    const { db, linear, writeApi, ops } = setup()
    linear.addIssue('ENG-1')
    const seen: unknown[] = []
    const spying = {
      ...writeApi,
      updateIssue: async (i: string, b: string) => (seen.push(ops()), writeApi.updateIssue(i, b)),
    }
    const out = await writeRefinedLinearIssue(
      { integrity: integrityStore(db), writeApi: spying },
      req(),
    )
    expect(seen).toEqual([[{ type: 'linear.issueUpdate', status: 'started', detail: 'ENG-1' }]])
    expect(ops()).toEqual([{ type: 'linear.issueUpdate', status: 'verified', detail: 'ENG-1' }])
    expect(out?.result.url).toBe('https://linear.app/x/issue/ENG-1')
  })

  it('create carries the client-assigned id on the row and to Linear', async () => {
    const { db, linear, writeApi, ops } = setup()
    const out = await writeRefinedLinearIssue(
      { integrity: integrityStore(db), writeApi },
      req({ target: { kind: 'create' } }),
    )
    const [row] = ops() as Array<{ detail: string }>
    const id = row!.detail.replace('id=', '')
    expect(linear.issues.get(id)?.identifier).toBe(out?.result.identifier)
  })

  it('malformed body: no write, no row, error surfaced', async () => {
    const { db, linear, writeApi, ops } = setup()
    await expect(
      writeRefinedLinearIssue(
        { integrity: integrityStore(db), writeApi },
        req({ refinedBody: ' ' }),
      ),
    ).rejects.toThrow()
    expect(linear.calls).toEqual([])
    expect(ops()).toEqual([])
  })

  it('missing/archived issue on update: recorded failure, never a create', async () => {
    const { db, linear, writeApi, ops } = setup()
    await expect(
      writeRefinedLinearIssue({ integrity: integrityStore(db), writeApi }, req()),
    ).rejects.toMatchObject({
      status: 422,
    })
    expect(ops()).toEqual([{ type: 'linear.issueUpdate', status: 'failed', detail: 'ENG-1' }])
    expect(linear.calls.some(c => c.kind === 'mutation')).toBe(false)
  })

  it('unknown outcome blocks the retry; after unblock the retry reconciles with no duplicate', async () => {
    const { db, linear, writeApi, ops } = setup()
    const create = req({ target: { kind: 'create' } })
    linear.failNextMutation = 'lost'
    await expect(
      writeRefinedLinearIssue({ integrity: integrityStore(db), writeApi }, create),
    ).rejects.toThrow()
    expect(ops()).toEqual([expect.objectContaining({ status: 'started' })])
    expect(
      await writeRefinedLinearIssue({ integrity: integrityStore(db), writeApi }, create),
    ).toBeUndefined()
    const { unblockOperation } = await import('@learnn/integrity')
    const key = (db.prepare(`SELECT key FROM operation_keys`).get() as { key: string }).key
    await unblockOperation(integrityStore(db), key)
    expect(
      await writeRefinedLinearIssue({ integrity: integrityStore(db), writeApi }, create),
    ).toBeDefined()
    expect(linear.issues.size).toBe(1)
  })

  it('a completed write does not repeat', async () => {
    const { db, linear, writeApi } = setup()
    linear.addIssue('ENG-1')
    await writeRefinedLinearIssue({ integrity: integrityStore(db), writeApi }, req())
    expect(
      await writeRefinedLinearIssue({ integrity: integrityStore(db), writeApi }, req()),
    ).toBeUndefined()
  })
})
