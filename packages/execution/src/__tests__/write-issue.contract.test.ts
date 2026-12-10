import { describe, it, expect, beforeEach } from 'vitest'
import { ProxyGitHubWriteApi, type RepoRef } from '@learnn/connectors'
import { FakeCredentialProxy } from '@learnn/connectors/test-utils'
import { OperationsStore, type Db } from '@learnn/integrity'
import { openOperationsTestDb } from '@learnn/integrity/test-utils'
import { writeRefinedIssue, type RefinementWriteDeps } from '../refinement/write-issue.js'

const repo: RepoRef = { owner: 'learnn-com', name: 'learnn-tag' }

let db: Db
let operations: OperationsStore

beforeEach(() => {
  db = openOperationsTestDb()
  operations = new OperationsStore(db)
})

function deps(proxy: FakeCredentialProxy): RefinementWriteDeps {
  return { writeApi: new ProxyGitHubWriteApi(proxy), operations }
}

function rowStates(): string[] {
  return (db.prepare('SELECT state FROM external_operations ORDER BY id').all() as { state: string }[]).map(
    r => r.state,
  )
}

describe('writeRefinedIssue — refinement write through the proxy', () => {
  it('updates the issue via the proxy and returns its link (AC-1, AC-4)', async () => {
    const proxy = new FakeCredentialProxy({ issues: [{ number: 29 }] })
    const result = await writeRefinedIssue(deps(proxy), {
      repo,
      refinedBody: 'refined content',
      target: { kind: 'update', issueNumber: 29 },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.issue.number).toBe(29)
      expect(result.link).toContain('/29')
    }
    expect(proxy.calls[0]?.operation).toBe('updateIssue')
    expect(rowStates()).toEqual(['succeeded'])
  })

  it('records the operations row BEFORE the proxy call (AC-2, OP-01)', async () => {
    const seen: string[] = []
    // A proxy that reports the ledger state observed at call time.
    const proxy = new FakeCredentialProxy({ issues: [{ number: 29 }] })
    const inner = proxy.execute.bind(proxy)
    proxy.execute = async req => {
      seen.push(...rowStates())
      return inner(req)
    }
    await writeRefinedIssue(deps(proxy), {
      repo,
      refinedBody: 'body',
      target: { kind: 'update', issueNumber: 29 },
    })
    expect(seen).toEqual(['pending']) // row existed, pending, before the call
  })

  it('creates a new issue when the target is create', async () => {
    const proxy = new FakeCredentialProxy()
    const result = await writeRefinedIssue(deps(proxy), {
      repo,
      refinedBody: 'new issue body',
      target: { kind: 'create', title: 'Title' },
    })
    expect(result.ok).toBe(true)
    expect(proxy.created).toHaveLength(1)
  })

  it('rejects a blank body with no write and a failed row (edge: invalid input)', async () => {
    const proxy = new FakeCredentialProxy({ issues: [{ number: 29 }] })
    const result = await writeRefinedIssue(deps(proxy), {
      repo,
      refinedBody: '   \n ',
      target: { kind: 'update', issueNumber: 29 },
    })
    expect(result).toEqual({ ok: false, reason: 'invalid-input', detail: expect.any(String) })
    expect(proxy.calls).toHaveLength(0) // the tool was never called
    expect(rowStates()).toEqual(['failed'])
  })

  it('surfaces a proxy refusal with no partial write (AC-3)', async () => {
    const proxy = new FakeCredentialProxy({
      allowedOperations: ['comment'],
      issues: [{ number: 29 }],
    })
    const result = await writeRefinedIssue(deps(proxy), {
      repo,
      refinedBody: 'body',
      target: { kind: 'update', issueNumber: 29 },
    })
    expect(result).toEqual({ ok: false, reason: 'refused', detail: expect.any(String) })
    expect(proxy.created).toHaveLength(0)
    expect(rowStates()).toEqual(['failed'])
  })

  it('falls back to a recorded failure on a missing/closed target, never a create (edge boundary)', async () => {
    const proxy = new FakeCredentialProxy({ issues: [{ number: 7, state: 'closed' }] })
    const missing = await writeRefinedIssue(deps(proxy), {
      repo,
      refinedBody: 'body',
      target: { kind: 'update', issueNumber: 999 },
    })
    expect(missing).toEqual({ ok: false, reason: 'missing', detail: expect.any(String) })
    const closed = await writeRefinedIssue(deps(proxy), {
      repo,
      refinedBody: 'body',
      target: { kind: 'update', issueNumber: 7 },
    })
    expect(closed).toEqual({ ok: false, reason: 'missing', detail: expect.any(String) })
    expect(proxy.created).toHaveLength(0) // no blind create happened
    expect(rowStates()).toEqual(['failed', 'failed'])
  })

  it('reports an outage as unavailable with the row failed (edge: system errors)', async () => {
    const proxy = new FakeCredentialProxy({ unavailable: true, issues: [{ number: 29 }] })
    const result = await writeRefinedIssue(deps(proxy), {
      repo,
      refinedBody: 'body',
      target: { kind: 'update', issueNumber: 29 },
    })
    expect(result).toEqual({ ok: false, reason: 'unavailable', detail: expect.any(String) })
    expect(rowStates()).toEqual(['failed'])
  })

  it('reuses the idempotency identity on retry: no duplicate effect (edge: system errors)', async () => {
    const proxy = new FakeCredentialProxy()
    const req = {
      repo,
      refinedBody: 'same body',
      target: { kind: 'create' as const, title: 'Same' },
    }
    const first = await writeRefinedIssue(deps(proxy), req)
    const second = await writeRefinedIssue(deps(proxy), req)
    expect(first.ok && second.ok).toBe(true)
    expect(proxy.created).toHaveLength(1) // one effect for the same logical write
    expect(rowStates()).toEqual(['succeeded'])
  })
})
