import { createRequire } from 'node:module'
import { expect, it } from 'vitest'
import type { InstallationTokenProvider } from '@learnn/connectors'
import { makeTestConfig, boundChannel } from '@learnn/shared/test-utils'
import {
  type Options,
  create,
  message,
  mount,
  open,
  prompt,
  send,
  session,
  stream,
  transport,
} from './sessions-http.js'

const config = makeTestConfig()
const url = 'https://github.com/' + boundChannel(config).repo
const head = 'GET https://api.github.com/repos/' + boundChannel(config).repo + '/commits/HEAD'
const readGrant = 'fixture-pilot-contents-read'
type Run = Awaited<ReturnType<typeof open>>

const denial = {
  id: 'evt_clone',
  processed_at: '2026-10-28T11:59:59Z',
  type: 'session.error',
  error: {
    type: 'repository_authentication_error',
    repository_url: url,
    message: 'Clone denied',
    retry_status: { type: 'retrying' },
  },
}

const serviceSecrets = [
  config.github.token!,
  config.slack.signingSecret,
  config.slack.botToken,
  config.slack.appToken,
  config.anthropic.apiKey,
]

// GitHub access for HEAD does not grant clone access. A denied mount leaves the session running.
function clone(run: ReturnType<typeof transport>, required: string | undefined) {
  const request = run.calls.find(c => c.route === create)?.body as {
    resources?: { authorization_token?: string }[]
  }
  if (required && request?.resources?.[0]?.authorization_token !== required) {
    run.frame(denial)
  }
  run.frame({ type: 'agent.message', content: [{ type: 'text', text: 'review' }] })
  run.frame({ type: 'session.status_idle', stop_reason: { type: 'end_turn' }, stop_details: null })
  run.drop()
}

function isolated(run: Run, token?: string) {
  const extraHeaders = [...run.calls, ...run.reads].map(({ headers }, i) =>
    [...headers].filter(([key]) => key !== (i === 0 ? 'authorization' : 'x-api-key')),
  )
  const exposed = JSON.stringify([
    run.posts,
    run.updates,
    extraHeaders,
    run.reads.map(c => c.route),
  ])
  for (const secret of [...serviceSecrets, token]) {
    if (secret) expect(exposed).not.toContain(secret)
  }
}

function checkRequests(run: Run, sha: string, token?: string, options: Options = {}) {
  run.checkWire()
  const stoppedBeforePrompt = options.history && run.calls.length === 3
  expect(run.routes()).toEqual(
    stoppedBeforePrompt ? [head, create, stream] : [head, create, stream, send],
  )
  expect(run.calls[0]!.headers.get('authorization')).toBe(
    options.anonymous ? null : 'Bearer ' + config.github.token,
  )
  const resource = {
    type: 'github_repository',
    url,
    checkout: { type: 'commit', sha },
    ...(token && { authorization_token: token }),
  }
  expect
    .soft(run.calls.map(c => c.body))
    .toStrictEqual([
      undefined,
      { ...mount, resources: [resource] },
      undefined,
      ...(stoppedBeforePrompt ? [] : [{ events: [message(prompt)] }]),
    ])
  isolated(run, token)
}

async function checkout(
  headSha: string,
  cloneToken?: string,
  required?: string,
  options: Options = {},
) {
  const run = await open({ ...options, headSha, ...(cloneToken !== undefined && { cloneToken }) })
  if (!run.outcome.ok) throw new Error(run.outcome.notice)
  clone(run, required)
  await run.outcome.conversation.done
  run.anchored()
  return run
}

function published(run: Run) {
  expect(run.publications).toHaveLength(1)
  expect(run.publications[0]![0]).toEqual({
    jobId: session,
    status: 'completed',
    output: 'review',
  })
  expect(run.edits.map(edit => edit.state)).toEqual([
    [false, false],
    [true, false],
    [true, true],
  ])
  for (const field of run.edits[0]!.fields) expect(field).toContain('review')
  for (const field of run.edits.at(-1)!.fields) expect(field).toBe('review\n\nRun complete.')
}

it.each([
  [readGrant, 'c'],
  ['fixture-rotated-read', 'd'],
])('M1 private checkout accepts only the current repository read grant %s', async (token, hex) => {
  const sha = hex.repeat(40)
  const run = await checkout(sha, token, token)
  checkRequests(run, sha, token)
  published(run)
})

it.each([...serviceSecrets, '  ' + config.github.token + '  '])(
  'M1 clone-grant-isolation excludes service secret %s',
  async token => {
    const sha = 'a'.repeat(40)
    const run = await checkout(sha, token, readGrant)
    checkRequests(run, sha)
    run.unpublished(/interrupt/i)
    expect(await run.result()).toEqual({ jobId: session, status: 'failed', output: '' })
  },
)

it('M2 public checkout needs no clone credential', async () => {
  const sha = 'e'.repeat(40)
  const run = await checkout(sha)
  published(run)
  checkRequests(run, sha)
})

it('M2 anonymous public HEAD pins the commit without a grant', async () => {
  const sha = '2'.repeat(40)
  const run = await checkout(sha, undefined, undefined, { anonymous: true })
  checkRequests(run, sha, undefined, { anonymous: true })
  published(run)
})

it('head-authorization keeps a configured grant exclusive to the mount after anonymous HEAD', async () => {
  const sha = '3'.repeat(40)
  const run = await checkout(sha, readGrant, readGrant, { anonymous: true })
  checkRequests(run, sha, readGrant, { anonymous: true })
  published(run)
})

it('pins HEAD with an App read grant and sends only the mount grant to Anthropic', async () => {
  const sha = '4'.repeat(40)
  const requests: Parameters<InstallationTokenProvider['token']>[] = []
  const run = await checkout(sha, 'legacy', 'scoped-mount', {
    appTokens: {
      token: async (repo, use) => {
        requests.push([repo, use])
        return { ok: true, value: 'scoped-' + use }
      },
    },
  })

  const [owner, name] = boundChannel(config).repo.split('/')
  expect(requests).toEqual([
    [{ owner, name }, 'read'],
    [{ owner, name }, 'mount'],
  ])
  expect(run.calls[0]?.headers.get('authorization')).toBe('Bearer scoped-read')
  expect(run.calls[1]?.body).toMatchObject({
    resources: [{ url, checkout: { sha }, authorization_token: 'scoped-mount' }],
  })
  expect(JSON.stringify(run.calls.slice(1).map(call => call.body))).not.toContain('scoped-read')
  run.checkWire()
  published(run)
})

it('M2 anonymous HEAD refusal stops even with a clone grant', async () => {
  const run = await open({ anonymous: true, reject: 'head', cloneToken: readGrant })
  expect(run.outcome.ok).toBe(false)
  expect(run.routes()).toEqual([head])
  expect(run.calls[0]!.headers.has('authorization')).toBe(false)
  isolated(run, readGrant)
  run.unpublished(/couldn't start.*revision unavailable/i)
})

it.each([undefined, '', '   '])(
  'M3 private checkout without a grant (%j) cannot publish',
  async token => {
    const sha = 'f'.repeat(40)
    const run = await checkout(sha, token, readGrant)
    run.unpublished(/interrupt/i)
    expect(await run.result()).toEqual({ jobId: session, status: 'failed', output: '' })
    checkRequests(run, sha)
  },
)

it('M4 rejected private grant cannot publish even after output and end_turn', async () => {
  const sha = '1'.repeat(40)
  const revoked = 'fixture-revoked'
  const run = await checkout(sha, revoked, readGrant)
  run.unpublished(/interrupt/i)
  expect(await run.result()).toEqual({ jobId: session, status: 'failed', output: '' })
  checkRequests(run, sha, revoked)
})

const retry = {
  ...denial,
  id: 'evt_retry',
  processed_at: '2026-10-28T11:59:58Z',
  error: { type: 'model_overloaded_error', message: 'busy', retry_status: { type: 'retrying' } },
}
const retries = [retry, { ...retry, id: 'evt_again', processed_at: denial.processed_at }]
const sha = '1'.repeat(40)

async function historyDenied(options: Options, token?: string) {
  const run = await checkout(sha, token, undefined, options)
  checkRequests(run, sha, token, options)
  expect.soft(run.state()).toEqual([false, false])
  expect.soft(await run.result()).toEqual({ jobId: session, status: 'failed', output: '' })
  expect.soft(JSON.stringify(run.edits)).not.toContain('review')
  run.unpublished(/interrupt/i)
  expect(run.reads.length).toBeGreaterThan(0)
}

it.each([
  { token: undefined, duringHandshake: false },
  { token: 'fixture-revoked', duringHandshake: false },
  { token: readGrant, duringHandshake: false },
  { token: undefined, duringHandshake: true },
])(
  'M4 clone-denial-timing history alone denies %j before live output and end_turn',
  async ({ token, duringHandshake }) => {
    await historyDenied({ history: [denial], duringHandshake }, token)
  },
)

const repositoryErrors = ['authentication', 'forbidden', 'not_found', 'clone', 'checkout'].flatMap(
  reason =>
    [url, null].map(repository_url => ({
      ...denial.error,
      type: 'repository_' + reason + '_error',
      repository_url,
    })),
)

it.each(repositoryErrors)(
  'M4 history-repository-errors $type ($repository_url) after retry on the same page',
  async error => {
    await historyDenied({ history: [retry, { ...denial, error }] })
  },
)

it.each(repositoryErrors)(
  'M4 history-query $type ($repository_url) after retry on the preceding page',
  async error => {
    await historyDenied({
      history: [retry, { ...denial, error }],
      pageSize: 1,
      duringHandshake: true,
    })
  },
)

const laterRetry = { ...retry, id: 'evt_later', processed_at: '2026-10-28T11:59:59.500Z' }

const cleanPages = [...retries, laterRetry]
// Replace only the last event in traversal order. The provider chooses the order.
const thirdPage = (['asc', 'desc'] as const).map(order => {
  const last = order === 'asc' ? laterRetry : retry
  const history = cleanPages.map(event =>
    event === last ? { ...denial, processed_at: event.processed_at } : event,
  )
  return { order, history }
})

it.each(thirdPage)('M4 history-query denial on page three in $order order', async ({ history }) => {
  await historyDenied({ history, pageSize: 1 })
})

it('M4 history-middle cannot skip a denial between retries in either sort order', async () => {
  await historyDenied({ history: [retry, denial, laterRetry], pageSize: 1 })
})

it.each([
  { history: [], pageSize: 1 },
  { history: [retry], pageSize: 1 },
  { history: retries, pageSize: 2 },
  { history: retries, pageSize: 1 },
  { history: cleanPages, pageSize: 1 },
])('M4 clean history %# publishes once', async options => {
  const run = await checkout(sha, undefined, undefined, options)
  checkRequests(run, sha)
  published(run)
})

const faults = (['forbidden', 'invalid-json'] as const).flatMap(kind =>
  [1, 2].map(page => ({ kind, page })),
)

it.each(faults)('M4 history-unavailable $kind on page $page cannot publish', async historyFault => {
  let reached = false
  const run = await open({
    history: historyFault.page === 2 ? cleanPages : [retry, denial],
    pageSize: 1,
    historyFault: {
      ...historyFault,
      reached: () => {
        reached = true
      },
    },
  })
  if (run.outcome.ok) {
    clone(run, undefined)
    await run.outcome.conversation.done
  }
  run.checkWire()
  expect.soft(run.state()).toEqual([false, false])
  expect.soft(JSON.stringify(run.edits)).not.toContain('review')
  expect.soft(reached).toBe(true)
  expect.soft(run.reads.length).toBeGreaterThanOrEqual(historyFault.page)
  run.unpublished(/interrupt|couldn't start/i)
})

async function sdkHistory(options: Options) {
  const require = createRequire(import.meta.url)
  const { default: Anthropic } = createRequire(require.resolve('@learnn/session'))(
    '@anthropic-ai/sdk',
  )
  const http = transport(options)
  const client = new Anthropic({
    apiKey: 'sk-test',
    fetch: globalThis.fetch,
    baseURL: 'https://api.anthropic.com',
    maxRetries: 0,
  })
  const sessions = client.beta.sessions
  const { id } = await sessions.create(mount)
  return { sessions, id, http }
}

it('M4 SDK stream-readiness hides handshake denial until subscription completes', async () => {
  const options: Options = { history: [denial], duringHandshake: true }
  const { sessions, id } = await sdkHistory(options)
  const early: unknown[] = []
  options.onHandshake = async () => {
    early.push((await sessions.events.list(id)).data)
  }
  const events = await sessions.events.stream(id)
  expect(early).toEqual([[]])
  expect((await sessions.events.list(id)).data).toEqual([denial])
  events.controller.abort()
})

it('M4 SDK history lists the earlier denial without replay on the stream', async () => {
  const { sessions, id, http } = await sdkHistory({ history: [denial] })
  const events = await sessions.events.stream(id)
  const page = await sessions.events.list(id)
  expect(page.data).toEqual([denial])
  expect(page.hasNextPage()).toBe(false)
  await sessions.events.send(id, { events: [message(prompt)] })
  clone(http, undefined)
  const seen = []
  for await (const event of events) seen.push(event.type)
  expect(seen).toEqual(['agent.message', 'session.status_idle'])
})

it('M4 SDK history-query filters before pagination and follows the returned cursor', async () => {
  const { sessions, id } = await sdkHistory({ history: [retry, denial] })
  const messages = await sessions.events.list(id, { types: ['agent.message'], limit: 1 })
  expect(messages.data).toEqual([])
  expect(messages.hasNextPage()).toBe(false)
  const first = await sessions.events.list(id, { types: ['session.error'], limit: 1 })
  expect(first.data).toEqual([retry])
  expect(first.hasNextPage()).toBe(true)
  const second = await first.getNextPage()
  expect(second.data).toEqual([denial])
  expect(second.hasNextPage()).toBe(false)
  const latest = await sessions.events.list(id, { order: 'desc', limit: 1 })
  expect(latest.data).toEqual([denial])
  const prior = await sessions.events.list(id, { 'created_at[lt]': denial.processed_at })
  expect(prior.data).toEqual([retry])
})

it('M4 SDK clean history traverses both pages of transient errors', async () => {
  const { sessions, id } = await sdkHistory({ history: retries, pageSize: 1 })
  const seen = []
  for await (const event of sessions.events.list(id)) seen.push(event)
  expect(seen).toEqual(retries)
})

it.each(thirdPage)(
  'M4 history-continuation SDK follows two $order cursors',
  async ({ order, history }) => {
    const { sessions, id } = await sdkHistory({ history, pageSize: 1 })
    const first = await sessions.events.list(id, { order })
    expect(first.data).toEqual([order === 'asc' ? retry : laterRetry])
    const second = await first.getNextPage()
    expect(second.data).toEqual([retries[1]])
    const third = await second.getNextPage()
    expect(third.data).toEqual([
      { ...denial, processed_at: (order === 'asc' ? laterRetry : retry).processed_at },
    ])
    expect(third.hasNextPage()).toBe(false)
  },
)

it.each(faults.filter(fault => fault.page === 2))(
  'M4 history-fault-order SDK reaches $kind after a retry in both orders',
  async historyFault => {
    const { sessions, id } = await sdkHistory({ history: cleanPages, pageSize: 1, historyFault })
    for (const order of ['asc', 'desc']) {
      const first = await sessions.events.list(id, { order })
      expect(first.data).toEqual([order === 'asc' ? retry : laterRetry])
      const page = first.getNextPage()
      if (historyFault.kind === 'forbidden')
        await expect(page).rejects.toMatchObject({ status: 403 })
      else await expect(page).rejects.toBeInstanceOf(SyntaxError)
    }
  },
)

it.each(faults)('M4 SDK rejects $kind on page $page', async historyFault => {
  const { sessions, id } = await sdkHistory({ history: [retry, denial], pageSize: 1, historyFault })
  const first = sessions.events.list(id)
  if (historyFault.page === 2) expect((await first).data).toEqual([retry])
  const page = historyFault.page === 1 ? first : (await first).getNextPage()
  if (historyFault.kind === 'forbidden') await expect(page).rejects.toMatchObject({ status: 403 })
  else await expect(page).rejects.toBeInstanceOf(SyntaxError)
})

it.each([readGrant, 'fixture-revoked'])(
  'M5 SDK private mount with %s exercises the clone gate',
  async token => {
    const require = createRequire(import.meta.url)
    const { default: Anthropic } = createRequire(require.resolve('@learnn/session'))(
      '@anthropic-ai/sdk',
    )
    const http = transport({})
    const client = new Anthropic({
      apiKey: 'sk-test',
      fetch: globalThis.fetch,
      baseURL: 'https://api.anthropic.com',
      maxRetries: 0,
    })
    const resource = { ...mount.resources[0], authorization_token: token }
    const { id } = await client.beta.sessions.create({ ...mount, resources: [resource] })
    const events = await client.beta.sessions.events.stream(id)
    await client.beta.sessions.events.send(id, { events: [message(prompt)] })
    clone(http, readGrant)
    const seen = []
    for await (const event of events) seen.push(event.type)
    expect(http.calls[0]!.body).toStrictEqual({ ...mount, resources: [resource] })
    expect(seen).toEqual([
      ...(token === readGrant ? [] : ['session.error']),
      'agent.message',
      'session.status_idle',
    ])
  },
)
