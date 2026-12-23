import { describe, expect, it } from 'vitest'
import { RestGitHubWriteApi, RestSlackPostApi, writeConnectorsFromEnv } from '../rest-write.js'

type Call = { method: string; url: string; body?: unknown; auth: string | null }

function fakeFetch(route: (c: Call) => { status?: number; json: unknown }) {
  const calls: Call[] = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    const call: Call = {
      method: init?.method ?? 'GET',
      url: String(input),
      auth: headers.get('authorization'),
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
    }
    calls.push(call)
    const { status = 200, json } = route(call)
    return new Response(JSON.stringify(json), { status })
  }) as typeof globalThis.fetch
  return { fetch, calls }
}

describe('RestGitHubWriteApi', () => {
  it('creates an issue with the token and returns its html_url', async () => {
    const { fetch, calls } = fakeFetch(() => ({
      json: { html_url: 'https://github.com/o/r/issues/7' },
    }))
    const api = new RestGitHubWriteApi({ token: 't', fetch })
    expect(await api.createIssue('o/r', 'T', 'B')).toBe('https://github.com/o/r/issues/7')
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://api.github.com/repos/o/r/issues',
      body: { title: 'T', body: 'B' },
      auth: 'Bearer t',
    })
  })

  it('comments on an issue', async () => {
    const { fetch, calls } = fakeFetch(() => ({
      json: { html_url: 'https://github.com/o/r/issues/7#issuecomment-1' },
    }))
    const api = new RestGitHubWriteApi({ token: 't', fetch })
    expect(await api.commentIssue('o/r', 7, 'B')).toContain('issuecomment-1')
    expect(calls[0]?.url).toBe('https://api.github.com/repos/o/r/issues/7/comments')
  })

  it('finds an issue or a comment by marker, skipping pull requests', async () => {
    const { fetch } = fakeFetch(c =>
      c.url.includes('/comments')
        ? { json: [{ body: 'x <!-- k -->', html_url: 'https://github.com/o/r/issues/7#c' }] }
        : {
            json: [
              {
                body: 'x <!-- k -->',
                html_url: 'https://github.com/o/r/pull/9',
                pull_request: {},
              },
              { body: 'x <!-- k -->', html_url: 'https://github.com/o/r/issues/8' },
            ],
          },
    )
    const api = new RestGitHubWriteApi({ token: 't', fetch })
    expect(await api.findByMarker('o/r', '<!-- k -->', {})).toBe('https://github.com/o/r/issues/8')
    expect(await api.findByMarker('o/r', '<!-- k -->', { issueNumber: 7 })).toBe(
      'https://github.com/o/r/issues/7#c',
    )
    expect(await api.findByMarker('o/r', '<!-- other -->', {})).toBeUndefined()
  })

  it('paginates the marker lookup past the first 100 items', async () => {
    const filler = Array.from({ length: 100 }, () => ({ body: 'x', html_url: 'u' }))
    const { fetch } = fakeFetch(c =>
      c.url.includes('page=2')
        ? { json: [{ body: '<!-- k -->', html_url: 'https://github.com/o/r/issues/7#late' }] }
        : { json: filler },
    )
    const api = new RestGitHubWriteApi({ token: 't', fetch })
    expect(await api.findByMarker('o/r', '<!-- k -->', { issueNumber: 7 })).toBe(
      'https://github.com/o/r/issues/7#late',
    )
  })

  it('throws (unresolved) instead of reporting absent when the lookup is truncated', async () => {
    const filler = Array.from({ length: 100 }, () => ({ body: 'x', html_url: 'u' }))
    const { fetch } = fakeFetch(() => ({ json: filler }))
    const api = new RestGitHubWriteApi({ token: 't', fetch })
    await expect(api.findByMarker('o/r', '<!-- k -->', { issueNumber: 7 })).rejects.toThrow()
  })

  it('create lookup never calls GET /user (installation tokens get 403)', async () => {
    const { fetch, calls } = fakeFetch(c =>
      c.url.endsWith('/user') ? { status: 403, json: {} } : { json: [] },
    )
    const api = new RestGitHubWriteApi({ token: 't', fetch })
    expect(await api.findByMarker('o/r', '<!-- k -->', {})).toBeUndefined()
    expect(calls.some(c => c.url.endsWith('/user'))).toBe(false)
    expect(calls[0]?.url).not.toContain('creator=')
  })

  it('create lookup tries the configured creator before searching all authors', async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: [] }))
    const api = new RestGitHubWriteApi({ token: 't', fetch, creator: 'my-app[bot]' })
    expect(await api.findByMarker('o/r', '<!-- k -->', {})).toBeUndefined()
    expect(calls[0]?.url).toContain('creator=my-app%5Bbot%5D')
    expect(calls[1]?.url).not.toContain('creator=')
  })

  it.each([true, false])(
    'R179-04 searches all authors after a truncated creator scan (marker: %s)',
    async markerFound => {
      const marker = '<!-- idempotency-key:existing -->'
      const url = 'https://github.com/o/r/issues/9'
      const filler = Array.from({ length: 100 }, () => ({ body: 'other', html_url: 'u' }))
      const { fetch, calls } = fakeFetch(call => {
        if (call.method !== 'GET') return { status: 201, json: { html_url: 'duplicate' } }
        const filter = new URL(call.url).searchParams.get('creator')
        return { json: !filter && markerFound ? [{ body: marker, html_url: url }] : filler }
      })
      const connector = writeConnectorsFromEnv(
        { GITHUB_TOKEN: 'legacy-fixture', GITHUB_CREATOR_LOGIN: 'preferred' },
        fetch,
      )('issue.create')!
      const write = {
        op: 'issue.create',
        input: { repo: 'o/r', title: 'T', body: 'B' },
        idempotencyKey: 'existing',
        plannedAt: '2026-01-01T00:00:00Z',
      }

      if (markerFound) {
        expect
          .soft(await connector.reconcile(write))
          .toEqual({ outcome: 'succeeded', externalRef: url })
        expect.soft(await connector.execute(write)).toEqual({ externalRef: url })
      } else {
        expect.soft(await connector.reconcile(write)).toEqual({ outcome: 'unresolved' })
        await expect(connector.execute(write)).rejects.toThrow()
      }
      expect
        .soft(calls.filter(call => !call.url.includes('creator=')))
        .toHaveLength(markerFound ? 2 : 40)
      expect(calls.every(call => call.method === 'GET' && call.url.includes('since='))).toBe(true)
    },
  )

  it('create lookup with no creator is bounded by since: 21 full pages never reached', async () => {
    const filler = Array.from({ length: 100 }, () => ({ body: 'x', html_url: 'u' }))
    const { fetch, calls } = fakeFetch(c => ({ json: c.url.includes('since=') ? [] : filler }))
    const api = new RestGitHubWriteApi({ token: 't', fetch })
    const since = '2026-01-01T00:00:00.000Z'
    expect(await api.findByMarker('o/r', '<!-- k -->', { since })).toBeUndefined()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toContain(`since=${encodeURIComponent(since)}`)
  })

  it('throws with the HTTP status so the connector can classify it', async () => {
    const { fetch } = fakeFetch(() => ({ status: 422, json: {} }))
    const api = new RestGitHubWriteApi({ token: 't', fetch })
    await expect(api.createIssue('o/r', 'T', 'B')).rejects.toMatchObject({ status: 422 })
  })

  it('exists checks the issue of the url in the same repo', async () => {
    const { fetch, calls } = fakeFetch(c => ({
      status: c.url.endsWith('/7') ? 200 : 404,
      json: {},
    }))
    const api = new RestGitHubWriteApi({ token: 't', fetch })
    expect(await api.exists('o/r', 'https://github.com/o/r/issues/7')).toBe(true)
    expect(await api.exists('o/r', 'https://github.com/o/r/issues/8')).toBe(false)
    expect(await api.exists('o/r', 'https://github.com/x/y/issues/7')).toBe(false)
    expect(calls).toHaveLength(2)
  })
})

describe('RestSlackPostApi', () => {
  it('posts with the marker in metadata and returns ts', async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: { ok: true, ts: '1.2' } }))
    const api = new RestSlackPostApi({ token: 'x', fetch })
    expect(await api.postMessage('C1', 'hi', { threadTs: '1.0', marker: 'k' })).toBe('1.2')
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://slack.com/api/chat.postMessage',
      auth: 'Bearer x',
      body: {
        channel: 'C1',
        text: 'hi',
        thread_ts: '1.0',
        metadata: { event_type: 'learnn_operation', event_payload: { key: 'k' } },
      },
    })
  })

  it('maps ok:false to a definite 400 and ratelimited to 429', async () => {
    let error = 'channel_not_found'
    const { fetch } = fakeFetch(() => ({ json: { ok: false, error } }))
    const api = new RestSlackPostApi({ token: 'x', fetch })
    await expect(api.postMessage('C1', 'hi', {})).rejects.toMatchObject({ status: 400 })
    error = 'ratelimited'
    await expect(api.postMessage('C1', 'hi', {})).rejects.toMatchObject({ status: 429 })
  })

  it.each(['internal_error', 'fatal_error', 'service_unavailable', 'request_timeout'])(
    'maps ambiguous slack error %s to a non-definitive status',
    async error => {
      const { fetch } = fakeFetch(() => ({ json: { ok: false, error } }))
      const api = new RestSlackPostApi({ token: 'x', fetch })
      const err = await api.postMessage('C1', 'hi', {}).catch((e: unknown) => e)
      const status = (err as { status?: number }).status
      expect(status === undefined || status >= 500).toBe(true)
    },
  )

  it('finds by marker in history or in the thread', async () => {
    const messages = [
      { ts: '1.1', metadata: { event_payload: { key: 'other' } } },
      { ts: '1.2', metadata: { event_payload: { key: 'k' } } },
    ]
    const { fetch, calls } = fakeFetch(() => ({ json: { ok: true, messages } }))
    const api = new RestSlackPostApi({ token: 'x', fetch })
    expect(await api.findByMarker('C1', 'k')).toBe('1.2')
    expect(await api.findByMarker('C1', 'k', '1.0')).toBe('1.2')
    expect(await api.findByMarker('C1', 'none')).toBeUndefined()
    expect(calls[0]?.url).toContain('conversations.history')
    expect(calls[1]?.url).toContain('conversations.replies')
    expect(calls[1]?.url).toContain('ts=1.0')
  })

  it('exists finds the exact ts', async () => {
    const { fetch } = fakeFetch(c => ({
      json: {
        ok: true,
        messages: c.url.includes('latest=1.2') ? [{ ts: '1.2' }] : [{ ts: '0.9' }],
      },
    }))
    const api = new RestSlackPostApi({ token: 'x', fetch })
    expect(await api.exists('C1', '1.2')).toBe(true)
    expect(await api.exists('C1', '1.3')).toBe(false)
  })
})

describe('writeConnectorsFromEnv', () => {
  const { fetch } = fakeFetch(() => ({ json: {} }))

  it('resolves GitHub and Slack ops when their tokens are set', () => {
    const connectorFor = writeConnectorsFromEnv({ GITHUB_TOKEN: 'g', SLACK_BOT_TOKEN: 's' }, fetch)
    expect(connectorFor('issue.create')?.operations).toContain('issue.create')
    expect(connectorFor('issue.comment')?.operations).toContain('issue.comment')
    expect(connectorFor('slack.post')?.keyless).toBe(true)
    expect(connectorFor('linear.create')).toBeUndefined()
  })

  it('has no connector for a tool whose token is missing', () => {
    const connectorFor = writeConnectorsFromEnv({}, fetch)
    expect(connectorFor('issue.create')).toBeUndefined()
    expect(connectorFor('slack.post')).toBeUndefined()
  })
})

it.each([
  ['migration', 'legacy-user', 'app-bot[bot]'],
  ['rollback', 'app-bot[bot]', 'legacy-user'],
])('R179-04 reconciles and retries across %s', async (mode, creator, author) => {
  const marker = '<!-- idempotency-key:existing -->'
  const url = 'https://github.com/o/r/issues/9'
  const { fetch, calls } = fakeFetch(call => {
    if (call.method !== 'GET') return { status: 201, json: { html_url: 'duplicate' } }
    const filter = new URL(call.url).searchParams.get('creator')
    return { json: !filter || filter === author ? [{ body: marker, html_url: url }] : [] }
  })
  const provider =
    mode === 'migration'
      ? { token: async () => ({ ok: true as const, value: 'app-fixture' }) }
      : undefined
  const connector = writeConnectorsFromEnv(
    { GITHUB_TOKEN: 'legacy-fixture', GITHUB_CREATOR_LOGIN: creator },
    fetch,
    provider,
  )('issue.create')!
  const write = {
    op: 'issue.create',
    input: { repo: 'o/r', title: 'T', body: 'B' },
    idempotencyKey: 'existing',
    plannedAt: '2026-01-01T00:00:00Z',
  }
  expect.soft(await connector.reconcile(write)).toEqual({ outcome: 'succeeded', externalRef: url })
  expect.soft(await connector.execute(write)).toEqual({ externalRef: url })
  expect(calls.every(call => call.method === 'GET')).toBe(true)
})
