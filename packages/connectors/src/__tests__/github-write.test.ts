import { describe, it, expect } from 'vitest'
import {
  GITHUB_WRITE_OPERATIONS,
  assertWriteOperation,
  isWriteOperation,
  writeIdentity,
} from '../github-write.js'
import { ProxyGitHubWriteApi } from '../credential-proxy.js'
import { FakeCredentialProxy } from '../test-utils/index.js'
import type { RepoRef } from '../github.js'

const repo: RepoRef = { owner: 'learnn-com', name: 'learnn-tag' }

describe('write operation allow-list (CN-01..04, business rule)', () => {
  it('permits exactly update issue, create issue, comment', () => {
    expect([...GITHUB_WRITE_OPERATIONS]).toEqual(['updateIssue', 'createIssue', 'comment'])
    for (const op of GITHUB_WRITE_OPERATIONS) {
      expect(isWriteOperation(op)).toBe(true)
      expect(() => assertWriteOperation(op)).not.toThrow()
    }
  })

  it('rejects any operation outside the write list', () => {
    for (const op of ['deleteIssue', 'closeRepo', 'listIssues', 'transfer']) {
      expect(isWriteOperation(op)).toBe(false)
      expect(() => assertWriteOperation(op)).toThrow(/not allowed/)
    }
  })
})

describe('writeIdentity (idempotency identity, edge: no silent duplicate)', () => {
  it('is stable for the same logical write and distinct for a different one', () => {
    const a = writeIdentity({
      operation: 'updateIssue',
      input: { repo, issueNumber: 29, body: 'refined' },
    })
    const b = writeIdentity({
      operation: 'updateIssue',
      input: { repo, issueNumber: 29, body: 'refined' },
    })
    const c = writeIdentity({
      operation: 'updateIssue',
      input: { repo, issueNumber: 29, body: 'different' },
    })
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a.startsWith('github:')).toBe(true)
  })
})

describe('ProxyGitHubWriteApi routes every write through the proxy (AC-1)', () => {
  it('holds no token and reaches GitHub only via proxy.execute', async () => {
    const proxy = new FakeCredentialProxy({ issues: [{ number: 29 }] })
    const api = new ProxyGitHubWriteApi(proxy)
    // The connector exposes no credential surface at all.
    expect(Object.values(api as unknown as Record<string, unknown>)).not.toContain('ghp-test')

    const result = await api.updateIssue({ repo, issueNumber: 29, body: 'refined body' })
    expect(result).toEqual({ ok: true, value: { number: 29, url: expect.any(String) } })
    expect(proxy.calls).toHaveLength(1)
    expect(proxy.calls[0]?.operation).toBe('updateIssue')
    expect(proxy.calls[0]?.idempotencyKey).toBe(
      writeIdentity({
        operation: 'updateIssue',
        input: { repo, issueNumber: 29, body: 'refined body' },
      }),
    )
  })

  it('creates an issue through the proxy', async () => {
    const proxy = new FakeCredentialProxy()
    const api = new ProxyGitHubWriteApi(proxy)
    const result = await api.createIssue({ repo, title: 'New', body: 'body' })
    expect(result.ok).toBe(true)
    expect(proxy.created).toHaveLength(1)
  })

  it('surfaces a proxy refusal when the allow-list forbids the op (AC-3)', async () => {
    const proxy = new FakeCredentialProxy({
      allowedOperations: ['comment'],
      issues: [{ number: 29 }],
    })
    const api = new ProxyGitHubWriteApi(proxy)
    const result = await api.updateIssue({ repo, issueNumber: 29, body: 'x' })
    expect(result).toEqual({ ok: false, reason: 'refused', detail: expect.any(String) })
    // Refused before any effect: nothing was created.
    expect(proxy.created).toHaveLength(0)
  })

  it('reports a missing or closed update target as missing (edge boundary)', async () => {
    const proxy = new FakeCredentialProxy({ issues: [{ number: 7, state: 'closed' }] })
    const api = new ProxyGitHubWriteApi(proxy)
    expect(await api.updateIssue({ repo, issueNumber: 999, body: 'x' })).toEqual({
      ok: false,
      reason: 'missing',
      detail: expect.any(String),
    })
    expect(await api.updateIssue({ repo, issueNumber: 7, body: 'x' })).toEqual({
      ok: false,
      reason: 'missing',
      detail: expect.any(String),
    })
  })

  it('maps an outage to unavailable (edge: system errors)', async () => {
    const proxy = new FakeCredentialProxy({ unavailable: true, issues: [{ number: 29 }] })
    const api = new ProxyGitHubWriteApi(proxy)
    expect(await api.updateIssue({ repo, issueNumber: 29, body: 'x' })).toEqual({
      ok: false,
      reason: 'unavailable',
      detail: expect.any(String),
    })
  })

  it('reuses the identity on retry: a repeated create yields no duplicate', async () => {
    const proxy = new FakeCredentialProxy()
    const api = new ProxyGitHubWriteApi(proxy)
    const first = await api.createIssue({ repo, title: 'Same', body: 'same' })
    const second = await api.createIssue({ repo, title: 'Same', body: 'same' })
    expect(first).toEqual(second)
    expect(proxy.created).toHaveLength(1)
  })
})
