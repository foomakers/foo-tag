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
