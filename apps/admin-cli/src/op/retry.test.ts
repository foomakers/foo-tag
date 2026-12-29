import { describe, expect, it } from 'vitest'
import { GitHubWriteConnector, SlackPostConnector } from '@learnn/connectors'
import { FakeGitHubWriteApi, FakeSlackPostApi } from '@learnn/connectors/test-utils'
import { dispatchOperation } from '@learnn/execution'
import { getOperation, listAudit } from '@learnn/integrity'
import { retryOperation } from './retry.js'
import { openTestDb, runIntegrityMigrations, integrityStore } from '@learnn/storage-sqlite'

async function setup(behavior: 'landed-then-timeout' | 'reject-422' | 'timeout') {
  const db = openTestDb()
  runIntegrityMigrations(db)
  const api = new FakeGitHubWriteApi()
  const connector = new GitHubWriteConnector(api)
  api.behavior = behavior
  const { id } = await dispatchOperation(
    { integrity: integrityStore(db), connector },
    {
      runId: 'r',
      op: 'issue.create',
      input: { repo: 'o/r', title: 't', body: 'b' },
      idempotencyKey: 'k1',
    },
  )
  api.behavior = 'ok'
  return { db, id, api, connector }
}

describe('retryOperation', () => {
  it('failed op re-executes on the same key and succeeds, audited', async () => {
    const { db, id, api, connector } = await setup('reject-422')
    const res = await retryOperation(integrityStore(db), connector, { id, operatorId: 'U1' })
    expect(res.code).toBe(0)
    expect(await getOperation(integrityStore(db), id)).toMatchObject({
      state: 'succeeded',
      idempotencyKey: 'k1',
    })
    expect(api.landed[0]?.body).toContain('k1')
    expect(await listAudit(integrityStore(db), id)).toMatchObject([
      { actor: 'U1', action: 'retry-started', detail: 'failed' },
      { actor: 'U1', action: 'retry', detail: 'succeeded' },
    ])
  })

  it('retry of a write that already landed is not duplicated (key collapses to one effect)', async () => {
    const { db, id, api, connector } = await setup('landed-then-timeout')
    expect(api.landed).toHaveLength(1)
    await retryOperation(integrityStore(db), connector, { id, operatorId: 'U1' })
    expect(api.landed).toHaveLength(1)
    expect((await getOperation(integrityStore(db), id))?.state).toBe('succeeded')
  })

  it('still-ambiguous retry settles uncertain and is audited with the outcome', async () => {
    const { db, id, api, connector } = await setup('timeout')
    api.behavior = 'timeout'
    const res = await retryOperation(integrityStore(db), connector, { id, operatorId: 'U1' })
    expect(res.code).toBe(1)
    expect((await getOperation(integrityStore(db), id))?.state).toBe('uncertain')
    expect((await listAudit(integrityStore(db), id)).at(-1)).toMatchObject({
      action: 'retry',
      detail: 'uncertain',
    })
  })

  it('resolved op rejects a second retry as an audited no-op', async () => {
    const { db, id, api, connector } = await setup('reject-422')
    await retryOperation(integrityStore(db), connector, { id, operatorId: 'U1' })
    const res = await retryOperation(integrityStore(db), connector, { id, operatorId: 'U2' })
    expect(res.code).toBe(1)
    expect((await listAudit(integrityStore(db), id)).map(a => a.action)).toEqual([
      'retry-started',
      'retry',
      'retry-noop',
    ])
    expect(api.landed).toHaveLength(1)
  })

  it('key-less uncertain op is refused and steers to link', async () => {
    const { db, id, connector } = await setup('timeout')
    db.prepare('UPDATE operations SET idempotency_key = NULL WHERE id = ?').run(id)
    const res = await retryOperation(integrityStore(db), connector, { id, operatorId: 'U1' })
    expect(res.output).toMatch(/link/)
    expect((await getOperation(integrityStore(db), id))?.state).toBe('uncertain')
    expect((await listAudit(integrityStore(db), id))[0]?.action).toBe('retry-rejected')
  })

  it('uncertain Slack post (lookup cannot prove absence) is refused: retry could post twice', async () => {
    const db = openTestDb()
    runIntegrityMigrations(db)
    const api = new FakeSlackPostApi()
    const connector = new SlackPostConnector(api)
    api.behavior = 'landed-then-timeout'
    const { id } = await dispatchOperation(
      { integrity: integrityStore(db), connector },
      { runId: 'r', op: 'slack.post', input: { channel: 'C1', text: 'hi' } },
    )
    api.behavior = 'ok'
    api.findByMarker = async () => undefined // history lags
    const res = await retryOperation(integrityStore(db), connector, { id, operatorId: 'U1' })
    expect(res.code).toBe(1)
    expect(res.output).toMatch(/link/)
    expect(api.landed).toHaveLength(1)
    expect((await getOperation(integrityStore(db), id))?.state).toBe('uncertain')
    expect((await listAudit(integrityStore(db), id))[0]?.action).toBe('retry-rejected')
  })

  it('no connector: exit is audited', async () => {
    const { db, id } = await setup('timeout')
    const res = await retryOperation(integrityStore(db), undefined, { id, operatorId: 'U1' })
    expect(res.output).toMatch(/no connector/)
    expect((await listAudit(integrityStore(db), id))[0]).toMatchObject({
      actor: 'U1',
      action: 'retry-noconnector',
    })
  })

  it('unexpected error is reported as such, not as a concurrent resolution', async () => {
    const { db, id, connector } = await setup('timeout')
    const broken = Object.assign(Object.create(connector), {
      execute: async () => {
        throw new Error('boom')
      },
      classifyError: () => {
        throw new Error('db down')
      },
    })
    const res = await retryOperation(integrityStore(db), broken, { id, operatorId: 'U1' })
    expect(res.code).toBe(1)
    expect(res.output).toMatch(/db down/)
    expect(res.output).not.toMatch(/concurrently/)
    expect((await listAudit(integrityStore(db), id)).at(-1)?.action).toBe('retry-error')
  })
})
