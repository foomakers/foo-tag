import { describe, it, expect } from 'vitest'
import { FakeLinear } from '../test-utils/fake-linear.js'
import {
  assertAllowedGraphql,
  clientIssueId,
  linearIssueProxy,
  LINEAR_WRITE_OPERATIONS,
} from '../index.js'

function setup() {
  const linear = new FakeLinear()
  return { linear, proxy: linearIssueProxy('ENG', 'lin_key', linear.fetch) }
}

describe('linear write operation list', () => {
  it('lists exactly the three writes', () => {
    expect([...LINEAR_WRITE_OPERATIONS]).toEqual(['issueUpdate', 'issueCreate', 'commentCreate'])
  })
  it('allows queries and listed mutations', () => {
    expect(() => assertAllowedGraphql('query { issue(id: "x") { id } }')).not.toThrow()
    expect(() =>
      assertAllowedGraphql('mutation { issueUpdate(id: "x") { success } }'),
    ).not.toThrow()
  })
  it('rejects an unlisted non-destructive root after a listed one', () => {
    expect(() =>
      assertAllowedGraphql(
        'mutation { issueUpdate(id: "x") { success } teamCreate(input: {}) { success } }',
      ),
    ).toThrow(/not allowed: teamCreate/)
    expect(() =>
      assertAllowedGraphql(
        'mutation { issueUpdate(id: "x") { success } commentCreate(input: {}) { success } }',
      ),
    ).not.toThrow()
  })
  it('rejects unlisted mutations, mixed and destructive documents', () => {
    expect(() => assertAllowedGraphql('mutation { issueDelete(id: "x") { success } }')).toThrow()
    expect(() => assertAllowedGraphql('mutation { teamCreate(input: {}) { success } }')).toThrow()
    expect(() =>
      assertAllowedGraphql(
        'mutation { issueUpdate(id: "x") { success } issueDelete(id: "x") { success } }',
      ),
    ).toThrow()
    expect(() =>
      assertAllowedGraphql('query { a } mutation { issueDelete(id: "x") { success } }'),
    ).toThrow()
  })
})

describe('linearIssueProxy', () => {
  it('updates an existing issue, injecting the key host-side', async () => {
    const { linear, proxy } = setup()
    linear.addIssue('ENG-1')
    expect(await proxy.updateIssue('ENG-1', 'refined')).toEqual({
      identifier: 'ENG-1',
      url: 'https://linear.app/x/issue/ENG-1',
    })
    expect(linear.issues.get('id-ENG-1')!.description).toBe('refined')
    expect(linear.calls.every(c => c.auth === 'lin_key')).toBe(true)
    expect(linear.calls.filter(c => c.kind === 'mutation').map(c => c.field)).toEqual([
      'issueUpdate',
    ])
  })

  it('refuses missing, archived and other-team issues without any mutation', async () => {
    const { linear, proxy } = setup()
    linear.addIssue('ENG-2', 'old', 'ENG', '2026-01-01')
    linear.addIssue('OPS-3', 'old', 'OPS')
    for (const id of ['ENG-9', 'ENG-2', 'OPS-3'])
      expect(await proxy.updateIssue(id, 'x')).toBeUndefined()
    expect(linear.calls.some(c => c.kind === 'mutation')).toBe(false)
  })

  it('refuses malformed input and a missing key with no call', async () => {
    const { linear, proxy } = setup()
    linear.addIssue('ENG-1')
    expect(await proxy.updateIssue('ENG-1', '  ')).toBeUndefined()
    expect(await proxy.updateIssue('bad id', 'x')).toBeUndefined()
    expect(
      await linearIssueProxy('ENG', undefined, linear.fetch).updateIssue('ENG-1', 'x'),
    ).toBeUndefined()
    expect(linear.calls).toEqual([])
  })

  it('creates with the client-assigned id', async () => {
    const { linear, proxy } = setup()
    const id = clientIssueId('ENG', 'body')
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const written = await proxy.createIssue(id, 'Title', 'body')
    expect(written?.identifier).toBe('ENG-100')
    expect(linear.issues.get(id)?.title).toBe('Title')
  })

  it('a retry after a lost response reconciles to the same issue, no duplicate', async () => {
    const { linear, proxy } = setup()
    const id = clientIssueId('ENG', 'body')
    linear.failNextMutation = 'lost'
    await expect(proxy.createIssue(id, 'Title', 'body')).rejects.toThrow()
    expect((await proxy.createIssue(id, 'Title', 'body'))?.identifier).toBe('ENG-100')
    expect(linear.issues.size).toBe(1)
    expect(linear.calls.filter(c => c.field === 'issueCreate')).toHaveLength(1)
  })

  it('a 4xx is a definite rejection carrying its status; a 5xx is not', async () => {
    const { linear, proxy } = setup()
    linear.addIssue('ENG-1')
    linear.failNextMutation = 403
    await expect(proxy.updateIssue('ENG-1', 'x')).rejects.toMatchObject({ status: 403 })
    linear.failNextMutation = 502
    await expect(proxy.updateIssue('ENG-1', 'x')).rejects.not.toHaveProperty('status')
  })

  it('updating to the body Linear already holds returns the confirmed issue', async () => {
    const { linear, proxy } = setup()
    linear.addIssue('ENG-1')
    await proxy.updateIssue('ENG-1', 'refined')
    expect(await proxy.updateIssue('ENG-1', 'refined')).toMatchObject({ identifier: 'ENG-1' })
  })

  it('comments through the listed mutation', async () => {
    const { linear, proxy } = setup()
    expect(await proxy.commentCreate('id-1', 'hi')).toBe(true)
    expect(linear.calls.map(c => c.field)).toEqual(['commentCreate'])
  })
})
