import { describe, expect, it } from 'vitest'
import { GitHubWriteConnector } from '@learnn/connectors'
import { FakeGitHubWriteApi } from '@learnn/connectors/test-utils'
import { getOperation, listAudit, markInFlight, recordPlanned, settle } from '@learnn/integrity'
import { linkOperation } from './link.js'
import { openTestDb, runIntegrityMigrations, integrityStore } from '@learnn/storage-sqlite'

async function setup(state: 'uncertain' | 'succeeded' = 'uncertain') {
  const db = openTestDb()
  runIntegrityMigrations(db)
  const api = new FakeGitHubWriteApi()
  api.landed.push({ url: 'https://github.com/o/r/issues/1', body: 'x' })
  const id = await recordPlanned(integrityStore(db), {
    runId: 'r',
    type: 'issue.create',
    idempotencyKey: 'k',
  })
  await markInFlight(integrityStore(db), id)
  await settle(integrityStore(db), id, state)
  return { db, id, connector: new GitHubWriteConnector(api) }
}
const ref = 'https://github.com/o/r/issues/1'

describe('linkOperation', () => {
  it('valid ref → succeeded, bound, audited', async () => {
    const { db, id, connector } = await setup()
    const res = await linkOperation(integrityStore(db), connector, { id, ref, operatorId: 'U1' })
    expect(res.code).toBe(0)
    expect(await getOperation(integrityStore(db), id)).toMatchObject({
      state: 'succeeded',
      externalRef: ref,
    })
    expect(await listAudit(integrityStore(db), id)).toMatchObject([
      { actor: 'U1', action: 'link', detail: ref },
    ])
  })

  it('invalid ref is rejected; operation stays uncertain', async () => {
    const { db, id, connector } = await setup()
    const res = await linkOperation(integrityStore(db), connector, {
      id,
      ref: 'https://github.com/o/r/issues/99',
      operatorId: 'U1',
    })
    expect(res.code).toBe(1)
    expect((await getOperation(integrityStore(db), id))?.state).toBe('uncertain')
    expect((await listAudit(integrityStore(db), id))[0]?.action).toBe('link-rejected')
  })

  it('second link on a resolved op is an audited no-op', async () => {
    const { db, id, connector } = await setup()
    await linkOperation(integrityStore(db), connector, { id, ref, operatorId: 'U1' })
    const res = await linkOperation(integrityStore(db), connector, { id, ref, operatorId: 'U2' })
    expect(res.code).toBe(1)
    expect((await listAudit(integrityStore(db), id)).map(a => a.action)).toEqual([
      'link',
      'link-noop',
    ])
  })

  it('unknown id and missing connector are rejected', async () => {
    const { db, id } = await setup()
    expect(
      (await linkOperation(integrityStore(db), undefined, { id: 99, ref, operatorId: 'U1' })).code,
    ).toBe(1)
    expect(
      (await linkOperation(integrityStore(db), undefined, { id, ref, operatorId: 'U1' })).output,
    ).toMatch(/no connector/)
  })

  it('no connector: exit is audited', async () => {
    const { db, id } = await setup()
    const res = await linkOperation(integrityStore(db), undefined, { id, ref, operatorId: 'U1' })
    expect(res.output).toMatch(/no connector/)
    expect((await listAudit(integrityStore(db), id))[0]).toMatchObject({
      actor: 'U1',
      action: 'link-noconnector',
    })
  })
})
