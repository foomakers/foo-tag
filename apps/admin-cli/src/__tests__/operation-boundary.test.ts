import { describe, expect, it } from 'vitest'
import { GitHubWriteConnector, SlackPostConnector } from '@learnn/connectors'
import { FakeGitHubWriteApi, FakeSlackPostApi } from '@learnn/connectors/test-utils'
import { dispatchOperation } from '@learnn/execution'
import { getOperation, listAudit, reconcileOperation } from '@learnn/integrity'
import { linkOperation } from '../op/link.js'
import { retryOperation } from '../op/retry.js'
import { openTestDb, runIntegrityMigrations, integrityStore } from '@learnn/storage-sqlite'

const issue = { runId: 'r', op: 'issue.create', input: { repo: 'o/r', title: 't', body: 'b' } }
const post = { runId: 'r', op: 'slack.post', input: { channel: 'C1', text: 'hi' } }

function github() {
  const db = openTestDb()
  runIntegrityMigrations(db)
  const api = new FakeGitHubWriteApi()
  return { db, api, connector: new GitHubWriteConnector(api) }
}
function slack() {
  const db = openTestDb()
  runIntegrityMigrations(db)
  const api = new FakeSlackPostApi()
  return { db, api, connector: new SlackPostConnector(api) }
}

describe('operation lifecycle boundary (fakes, no live calls)', () => {
  it('success: planned → in_flight → succeeded, one write', async () => {
    const { db, api, connector } = github()
    const res = await dispatchOperation({ integrity: integrityStore(db), connector }, issue)
    expect(await getOperation(integrityStore(db), res.id)).toMatchObject({
      state: 'succeeded',
      externalRef: res.externalRef,
    })
    expect(api.landed).toHaveLength(1)
  })

  it('uncertain then reconciled (found): lost response, write landed → succeeded, no re-execute', async () => {
    const { db, api, connector } = github()
    api.behavior = 'landed-then-timeout'
    const { id } = await dispatchOperation({ integrity: integrityStore(db), connector }, issue)
    expect((await getOperation(integrityStore(db), id))?.state).toBe('uncertain')
    expect(await reconcileOperation(integrityStore(db), id, r => connector.reconcile(r))).toBe(
      'succeeded',
    )
    expect(api.landed).toHaveLength(1)
  })

  it('uncertain then reconciled (absent): nothing landed → failed', async () => {
    const { db, api, connector } = github()
    api.behavior = 'timeout'
    const { id } = await dispatchOperation({ integrity: integrityStore(db), connector }, issue)
    expect(await reconcileOperation(integrityStore(db), id, r => connector.reconcile(r))).toBe(
      'failed',
    )
    expect(api.landed).toHaveLength(0)
  })

  it('uncertain unresolved, then operator link → succeeded + audit', async () => {
    const { db, api, connector } = slack()
    api.behavior = 'landed-then-timeout'
    const { id } = await dispatchOperation({ integrity: integrityStore(db), connector }, post)
    api.lookupUnavailable = true
    expect(await reconcileOperation(integrityStore(db), id, r => connector.reconcile(r))).toBe(
      'uncertain',
    )
    const res = await linkOperation(integrityStore(db), connector, {
      id,
      ref: 'C1:1.000',
      operatorId: 'U1',
    })
    expect(res.code).toBe(0)
    expect(await getOperation(integrityStore(db), id)).toMatchObject({
      state: 'succeeded',
      externalRef: 'C1:1.000',
    })
    expect(await listAudit(integrityStore(db), id)).toMatchObject([{ actor: 'U1', action: 'link' }])
  })

  it('uncertain unresolved, then operator retry → re-executed on the same key + audit', async () => {
    const { db, api, connector } = github()
    api.behavior = 'timeout'
    const { id } = await dispatchOperation(
      { integrity: integrityStore(db), connector },
      { ...issue, idempotencyKey: 'k7' },
    )
    api.lookupUnavailable = true
    expect(await reconcileOperation(integrityStore(db), id, r => connector.reconcile(r))).toBe(
      'uncertain',
    )
    api.behavior = 'ok'
    api.lookupUnavailable = false
    expect(
      (await retryOperation(integrityStore(db), connector, { id, operatorId: 'U1' })).code,
    ).toBe(0)
    expect(await getOperation(integrityStore(db), id)).toMatchObject({
      state: 'succeeded',
      idempotencyKey: 'k7',
    })
    expect(api.landed).toHaveLength(1)
    expect(await listAudit(integrityStore(db), id)).toMatchObject([
      { action: 'retry-started', detail: 'uncertain' },
      { action: 'retry', detail: 'succeeded' },
    ])
  })

  it('retry idempotency: a write that landed is not duplicated by retry', async () => {
    const { db, api, connector } = github()
    api.behavior = 'landed-then-timeout'
    const { id } = await dispatchOperation({ integrity: integrityStore(db), connector }, issue)
    api.behavior = 'ok'
    await retryOperation(integrityStore(db), connector, { id, operatorId: 'U1' })
    expect(api.landed).toHaveLength(1)
    expect((await getOperation(integrityStore(db), id))?.state).toBe('succeeded')
  })
})
