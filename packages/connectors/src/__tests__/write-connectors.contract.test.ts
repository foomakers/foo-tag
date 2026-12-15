import { describe, expect, it } from 'vitest'
import { GitHubWriteConnector } from '../github-write.js'
import { SlackPostConnector } from '../slack-post.js'
import {
  FakeGitHubWriteApi,
  FakeSlackPostApi,
  type FakeWriteBehavior,
} from '../test-utils/index.js'
import type { WriteConnector, WriteRequest } from '../write.js'

interface Rig {
  connector: WriteConnector
  req: WriteRequest
  behave(b: FakeWriteBehavior): void
  lookupDown(): void
  landedCount(): number
  /** Whether an absent write may be declared `failed` (key-less Slack cannot). */
  absentIsFailed: boolean
}

const github = (): Rig => {
  const api = new FakeGitHubWriteApi()
  return {
    connector: new GitHubWriteConnector(api),
    req: {
      op: 'issue.create',
      input: { repo: 'o/r', title: 't', body: 'b' },
      idempotencyKey: 'k1',
    },
    behave: b => (api.behavior = b),
    lookupDown: () => (api.lookupUnavailable = true),
    landedCount: () => api.landed.length,
    absentIsFailed: true,
  }
}
const slack = (): Rig => {
  const api = new FakeSlackPostApi()
  return {
    connector: new SlackPostConnector(api),
    req: { op: 'slack.post', input: { channel: 'C1', text: 'hi' }, idempotencyKey: 'k1' },
    behave: b => (api.behavior = b),
    lookupDown: () => (api.lookupUnavailable = true),
    landedCount: () => api.landed.length,
    absentIsFailed: false,
  }
}

describe.each([
  ['github', github],
  ['slack post', slack],
])('%s write connector contract', (_name, make) => {
  it('success → externalRef; reconcile finds it', async () => {
    const r = make()
    const { externalRef } = await r.connector.execute(r.req)
    expect(await r.connector.reconcile(r.req)).toEqual({ outcome: 'succeeded', externalRef })
    expect(await r.connector.verifyRef(r.req.op, externalRef)).toBe(true)
  })

  it('timeout classifies uncertain; landed write is found by reconcile (no re-execute)', async () => {
    const r = make()
    r.behave('landed-then-timeout')
    const err = await r.connector.execute(r.req).catch(e => e)
    expect(r.connector.classifyError(err)).toBe('uncertain')
    expect((await r.connector.reconcile(r.req)).outcome).toBe('succeeded')
    expect(r.landedCount()).toBe(1)
  })

  it('re-executing the same key after a landed write does not duplicate', async () => {
    const r = make()
    r.behave('landed-then-timeout')
    await r.connector.execute(r.req).catch(() => undefined)
    r.behave('ok')
    const again = await r.connector.execute(r.req)
    expect((await r.connector.reconcile(r.req)).outcome).toBe('succeeded')
    expect(again.externalRef).toBeTruthy()
    expect(r.landedCount()).toBe(1)
  })

  it('timeout with nothing landed → absent', async () => {
    const r = make()
    r.behave('timeout')
    await r.connector.execute(r.req).catch(() => undefined)
    expect((await r.connector.reconcile(r.req)).outcome).toBe(
      r.absentIsFailed ? 'failed' : 'unresolved',
    )
  })

  it('lookup failure or missing key → unresolved', async () => {
    const r = make()
    r.lookupDown()
    expect((await r.connector.reconcile(r.req)).outcome).toBe('unresolved')
    expect((await r.connector.reconcile({ ...r.req, idempotencyKey: undefined })).outcome).toBe(
      'unresolved',
    )
  })

  it('explicit rejection classifies failed', async () => {
    const r = make()
    r.behave('reject-422')
    const err = await r.connector.execute(r.req).catch(e => e)
    expect(r.connector.classifyError(err)).toBe('failed')
  })

  it('unknown operation rejected at the seam', async () => {
    const r = make()
    await expect(r.connector.execute({ ...r.req, op: 'repo.delete' })).rejects.toThrow(
      /not allowed/,
    )
    await expect(r.connector.reconcile({ ...r.req, op: 'repo.delete' })).rejects.toThrow(
      /not allowed/,
    )
  })

  it('verifyRef rejects a nonexistent or malformed ref', async () => {
    const r = make()
    expect(await r.connector.verifyRef(r.req.op, 'nope')).toBe(false)
    expect(await r.connector.verifyRef(r.req.op, 'https://github.com/o/r/issues/99')).toBe(false)
    expect(await r.connector.verifyRef(r.req.op, 'C1:99.000')).toBe(false)
  })
})
