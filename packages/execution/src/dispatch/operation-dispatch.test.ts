import { describe, it, expect } from 'vitest'
import { GitHubWriteConnector } from '@learnn/connectors'
import { FakeGitHubWriteApi } from '@learnn/connectors/test-utils'
import { getOperation } from '@learnn/integrity'
import { dispatchOperation, executeOperation } from './operation-dispatch.js'
import { openTestDb, runIntegrityMigrations, integrityStore } from '@learnn/storage-sqlite'

const req = { runId: 'r1', op: 'issue.create', input: { repo: 'o/r', title: 't', body: 'b' } }

function rig() {
  const db = openTestDb()
  runIntegrityMigrations(db)
  const api = new FakeGitHubWriteApi()
  return {
    db,
    api,
    deps: { integrity: integrityStore(db), connector: new GitHubWriteConnector(api) },
  }
}

describe('dispatchOperation', () => {
  it('row is planned with a key before the call; success settles succeeded', async () => {
    const { db, api, deps } = rig()
    let stateAtCall: string | undefined
    let keyAtCall: string | null | undefined
    const execute = deps.connector.execute.bind(deps.connector)
    deps.connector.execute = async r => {
      const row = await getOperation(integrityStore(db), 1)
      stateAtCall = row?.state
      keyAtCall = row?.idempotencyKey
      return execute(r)
    }
    const res = await dispatchOperation(deps, { ...req, idempotencyKey: 'k1' })
    expect(stateAtCall).toBe('in_flight')
    expect(keyAtCall).toBe('k1')
    expect(res.state).toBe('succeeded')
    expect(await getOperation(integrityStore(db), res.id)).toMatchObject({
      state: 'succeeded',
      externalRef: res.externalRef,
    })
    expect(api.landed).toHaveLength(1)
  })

  it('generates a stable key when none supplied and passes it to the connector', async () => {
    const { db, api, deps } = rig()
    const res = await dispatchOperation(deps, req)
    const key = (await getOperation(integrityStore(db), res.id))?.idempotencyKey
    expect(key).toBeTruthy()
    expect(api.landed[0]?.body).toContain(key)
  })

  it('passes the recorded plannedAt (ISO) to the connector', async () => {
    const { deps } = rig()
    let plannedAt: string | undefined
    const execute = deps.connector.execute.bind(deps.connector)
    deps.connector.execute = async r => {
      plannedAt = r.plannedAt
      return execute(r)
    }
    await dispatchOperation(deps, req)
    expect(plannedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/)
  })

  it('ambiguous error settles uncertain', async () => {
    const { db, api, deps } = rig()
    api.behavior = 'landed-then-timeout'
    const res = await dispatchOperation(deps, req)
    expect(res.state).toBe('uncertain')
    expect((await getOperation(integrityStore(db), res.id))?.state).toBe('uncertain')
  })

  it('explicit rejection settles failed', async () => {
    const { api, deps } = rig()
    api.behavior = 'reject-422'
    expect((await dispatchOperation(deps, req)).state).toBe('failed')
  })

  it('unknown operation is rejected before any row or call exists', async () => {
    const { db, api, deps } = rig()
    await expect(dispatchOperation(deps, { ...req, op: 'repo.delete' })).rejects.toThrow(
      /not allowed/,
    )
    expect(await getOperation(integrityStore(db), 1)).toBeUndefined()
    expect(api.landed).toHaveLength(0)
  })

  it('executeOperation re-drives a failed op on the same key', async () => {
    const { db, api, deps } = rig()
    api.behavior = 'reject-422'
    const first = await dispatchOperation(deps, { ...req, idempotencyKey: 'k9' })
    api.behavior = 'ok'
    const again = await executeOperation(deps, first.id)
    expect(again.state).toBe('succeeded')
    expect((await getOperation(integrityStore(db), first.id))?.idempotencyKey).toBe('k9')
    expect(api.landed[0]?.body).toContain('k9')
  })
})
