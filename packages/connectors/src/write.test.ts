import { describe, expect, it } from 'vitest'
import { GitHubWriteConnector } from './github-write.js'
import { SlackPostConnector } from './slack-post.js'
import { FakeGitHubWriteApi, FakeSlackPostApi } from './test-utils/fake-write-apis.js'
import { assertWriteOperation, classifyWriteError } from './write.js'

describe('assertWriteOperation', () => {
  it('rejects an operation outside the allow-list', () => {
    expect(() => assertWriteOperation({ operations: ['issue.create'] }, 'issue.delete')).toThrow(
      /not allowed/,
    )
  })
  it('accepts a listed operation', () => {
    expect(() =>
      assertWriteOperation({ operations: ['issue.create'] }, 'issue.create'),
    ).not.toThrow()
  })
})

describe('classifyWriteError', () => {
  it.each([
    [undefined],
    [new Error('socket hang up')],
    [{ status: 500 }],
    [{ status: 408 }],
    [{ status: 429 }],
  ])('ambiguous %o → uncertain', e => expect(classifyWriteError(e)).toBe('uncertain'))
  it.each([[{ status: 400 }], [{ status: 404 }], [{ status: 422 }]])(
    'client rejection %o → failed',
    e => expect(classifyWriteError(e)).toBe('failed'),
  )
})

describe('connector input validation', () => {
  const bad = [
    [
      new GitHubWriteConnector(new FakeGitHubWriteApi()),
      'issue.comment',
      { repo: 'o/r', body: 'b' },
    ],
    [new GitHubWriteConnector(new FakeGitHubWriteApi()), 'issue.create', { body: 'b' }],
    [new SlackPostConnector(new FakeSlackPostApi()), 'slack.post', { channel: 'C1' }],
  ] as const
  it.each(bad)(
    '%# malformed input is rejected before any call, as `failed`',
    async (c, op, input) => {
      const err = await c.execute({ op, input }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(Error)
      expect(c.classifyError(err)).toBe('failed')
    },
  )
})

describe('github create lookup bound', () => {
  it('passes plannedAt (minus skew margin) as since to the marker lookup', async () => {
    const api = new FakeGitHubWriteApi()
    const scopes: unknown[] = []
    const find = api.findByMarker.bind(api)
    api.findByMarker = async (repo, marker, scope) => {
      scopes.push(scope)
      return find(repo, marker)
    }
    const input = { repo: 'o/r', title: 't', body: 'b' }
    const plannedAt = '2026-01-01T00:10:00.000Z'
    await new GitHubWriteConnector(api).execute({
      op: 'issue.create',
      input,
      idempotencyKey: 'k',
      plannedAt,
    })
    await new GitHubWriteConnector(api).reconcile({
      op: 'issue.create',
      input,
      idempotencyKey: 'k',
      plannedAt,
    })
    const since = '2026-01-01T00:05:00.000Z'
    expect(scopes).toEqual([{ since }, { since }])
    expect(api.landed).toHaveLength(1)
  })
})
