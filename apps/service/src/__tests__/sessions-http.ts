import { afterEach, expect, onTestFinished, vi } from 'vitest'
import type { InstallationTokenProvider } from '@learnn/connectors'
import { makeTestConfig, boundChannel } from '@learnn/shared/test-utils'
import { openSandboxConversation, recordingLogger } from '@learnn/session/test-utils'
import { configuredProvider } from '../sandbox.js'
import { InMemoryObjectStore } from '@learnn/integrity'
import { publishCompletedRun } from '../sandbox-result.js'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'

const config = makeTestConfig()
const { channelId, repo } = boundChannel(config)
const target = { channelId, threadTs: '1.1' }
export const session = 'sesn_011CZkZAtmR3yMPDzynEDxu7'
const root = 'https://api.anthropic.com/v1/sessions'
const head = 'https://api.github.com/repos/' + repo + '/commits/HEAD'
export const create = 'POST ' + root
export const stream = 'GET ' + root + '/' + session + '/events/stream'
export const send = 'POST ' + root + '/' + session + '/events'
const history = 'GET ' + root + '/' + session + '/events'
export const prompt = 'edit the café guide'
export const interrupt = { type: 'user.interrupt' }
export const message = (text: string) => ({
  type: 'user.message',
  content: [{ type: 'text', text }],
})
export const mount = {
  agent: 'agent_011CZkZ9X2dpNyB7HsEFoRfW',
  environment_id: 'env_011CZkZ9X2dpNyB7HsEFoRfW',
  resources: [
    {
      type: 'github_repository',
      url: 'https://github.com/' + repo,
      checkout: { type: 'commit', sha: 'b'.repeat(40) },
    },
  ],
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

export type Options = {
  headSha?: string
  anonymous?: boolean
  cloneToken?: string
  appTokens?: InstallationTokenProvider
  history?: { id: string; type: string; processed_at: string }[]
  pageSize?: number
  historyFault?: { page: number; kind: 'forbidden' | 'invalid-json'; reached?: () => void }
  onHandshake?: () => Promise<void>
  duringHandshake?: boolean
  reject?: 'head' | 'create' | 'stream' | 'bodyless' | 'send' | 'race' | 'edit'
  selection?: 'global' | 'unrelated' | 'docker' | 'dockerGlobal' | 'dockerUnrelated'
  refuseInterrupt?: boolean
  post?: Promise<{ ts: string }>
  id?: unknown
  missing?: string
}

function eventStream() {
  let writer: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      writer = controller
    },
  })
  let seq = 0
  function frame<T extends { type: string }>(event: T) {
    const data = { id: 'evt_' + ++seq, processed_at: '2026-10-28T12:00:00Z', ...event }
    const bytes = new TextEncoder().encode(
      'event: ' + event.type + '\r\ndata: ' + JSON.stringify(data) + '\r\n\r\n',
    )
    const split = bytes.indexOf(0xc3) + 1 || 13
    writer.enqueue(bytes.slice(0, split))
    writer.enqueue(bytes.slice(split))
  }
  return {
    frame,
    body,
    echoInterrupt() {
      if (writer.desiredSize === 0) return
      frame(interrupt)
      frame({ type: 'session.status_idle', stop_reason: { type: 'end_turn' }, stop_details: null })
    },
    drop: () => writer.close(),
    readError: () => writer.error(new Error('read interrupted')),
    corrupt: () => writer.enqueue(new TextEncoder().encode('data: {bad}\n\n')),
  }
}

const rejected = () => Response.json({}, { status: 400 })
const jsonType = /^application\/json(?:;|$)/i

const emptyStream = () =>
  new Response(null, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })

function responder(options: Options, events: ReturnType<typeof eventStream>, early: string[]) {
  const id = options.id ?? session
  let ready = false
  async function accept(raw: string) {
    if (raw.includes('user.interrupt')) {
      if (options.refuseInterrupt) return rejected()
      if (options.reject === 'edit' || options.post) events.echoInterrupt()
      return Response.json({ data: [] })
    }
    if (!ready) early.push(raw)
    if (options.reject === 'race') {
      events.frame({
        type: 'session.status_idle',
        stop_reason: { type: 'end_turn' },
        stop_details: null,
      })
      await new Promise(resolve => setImmediate(resolve))
      return rejected()
    }
    return ready && options.reject !== 'send' ? Response.json({ data: [] }) : rejected()
  }
  async function subscribe() {
    if (options.reject === 'stream') return rejected()
    if (options.reject === 'bodyless') return emptyStream()
    // The live stream has no replay. Sending while the handshake is pending loses events.
    await new Promise(resolve => setImmediate(resolve))
    await options.onHandshake?.()
    ready = true
    return new Response(events.body, { headers: { 'content-type': 'text/event-stream' } })
  }
  function respond(route: string, raw: string) {
    switch (route) {
      case 'GET ' + head:
        return options.reject === 'head'
          ? rejected()
          : Response.json({ sha: options.headSha ?? mount.resources[0]!.checkout.sha })
      case create:
        return options.reject === 'create' ? rejected() : Response.json({ id })
      case stream:
        return subscribe()
      case send:
        return accept(raw)
      default:
        return Response.json({}, { status: 404 })
    }
  }
  return { respond, list: (url: string) => historyPage(options, url, ready) }
}

export function transport(options: Options) {
  const calls: { route: string; body: unknown; headers: Headers }[] = []
  // Keep history reads separate from the create / subscribe / send sequence.
  const reads: typeof calls = []
  const events = eventStream()
  const early: string[] = []
  const { respond, list } = responder(options, events, early)
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const route = request.method + ' ' + request.url
    const raw = await request.text()
    const call = { route, body: raw ? JSON.parse(raw) : undefined, headers: request.headers }
    if (route.split('?')[0] === history && calls.some(c => c.route === create)) {
      reads.push(call)
      return list(request.url)
    }
    calls.push(call)
    if (request.method === 'POST' && !jsonType.test(request.headers.get('content-type') ?? ''))
      return Response.json({}, { status: 415 })
    return respond(route, raw)
  })
  return {
    calls,
    reads,
    early,
    ...events,
    refuseInput: () => {
      options.reject = 'send'
    },
  }
}

function historyPage(options: Options, url: string, ready: boolean) {
  const params = new URL(url).searchParams
  const types = [...params.getAll('types[]'), ...params.getAll('types')]
  const past = options.duringHandshake && !ready ? [] : (options.history ?? [])
  const matches = past.filter(
    e => (!types.length || types.includes(e.type)) && inWindow(params, Date.parse(e.processed_at)),
  )
  if (params.get('order') === 'desc') matches.reverse()
  return pageResponse(options, params, matches)
}

function inWindow(params: URLSearchParams, time: number) {
  for (const [key, value] of params) {
    const bound = Date.parse(value)
    if (key === 'created_at[gt]' && !(time > bound)) return false
    if (key === 'created_at[gte]' && !(time >= bound)) return false
    if (key === 'created_at[lt]' && !(time < bound)) return false
    if (key === 'created_at[lte]' && !(time <= bound)) return false
  }
  return true
}

function historyError(kind: string) {
  if (kind === 'forbidden') return Response.json({}, { status: 403 })
  return new Response('{bad', { headers: { 'content-type': 'application/json' } })
}

function pageOffset(matches: NonNullable<Options['history']>, cursor: string | null) {
  if (cursor === null) return 0
  const offset = matches.findIndex(e => 'after-' + e.id === cursor) + 1
  return offset && matches[offset] ? offset : -1
}

function pageResponse(
  options: Options,
  params: URLSearchParams,
  matches: NonNullable<Options['history']>,
) {
  const limit = Math.min(options.pageSize ?? 100, Number(params.get('limit') ?? 100))
  const offset = pageOffset(matches, params.get('page'))
  if (!Number.isInteger(limit) || limit < 1) return rejected()
  if (offset < 0) return rejected()
  if (options.historyFault?.page === 1 + offset / limit) {
    options.historyFault.reached?.()
    return historyError(options.historyFault.kind)
  }
  const end = offset + limit
  return Response.json({
    data: matches.slice(offset, end),
    next_page: end < matches.length ? 'after-' + matches[end - 1]!.id : null,
  })
}

function feedback(options: Options) {
  const db = openTestDb()
  onTestFinished(() => db.close())
  const publish = publishCompletedRun(sqlitePorts(db), new InMemoryObjectStore())
  const publications: Parameters<typeof publish>[] = []
  const publishCompleted: typeof publish = (...args) => {
    publications.push(args)
    return publish(...args)
  }
  const state = () => [
    !!db.prepare('SELECT 1 FROM manifests WHERE run_id=? AND verified=1').get(session),
    !!db.prepare('SELECT 1 FROM published_results WHERE run_id=?').get(session),
  ]
  const edits: { fields: string[]; state: boolean[] }[] = []
  const slackError = new Error('Slack refused')
  const slack = recordingProgress({
    postMessage: () => options.post,
    update(m) {
      edits.push({ fields: [m.text, m.blocks[0]!.text.text], state: state() })
      if (options.reject === 'edit' && m.text.includes('partial')) throw slackError
    },
  })
  function anchored(requireEdit = true) {
    expect(slack.posts).toMatchObject([{ channel: channelId, thread_ts: target.threadTs }])
    if (requireEdit) expect(slack.updates.length).toBeGreaterThan(0)
    for (const m of slack.updates) expect(m).toMatchObject({ channel: channelId, ts: '2.1' })
  }
  return { ...slack, publishCompleted, publications, edits, state, anchored, slackError }
}

function configure(options: Options) {
  const providers = {
    global: ['managed-agents', undefined],
    dockerGlobal: ['docker-pi', undefined],
    unrelated: ['managed-agents', { OTHER: 'docker-pi' }],
    dockerUnrelated: ['docker-pi', { OTHER: 'managed-agents' }],
    docker: ['managed-agents', { [channelId]: 'docker-pi' }],
    managed: ['docker-pi', { [channelId]: 'managed-agents' }],
  } as const
  const [provider, overrides] = providers[options.selection ?? 'managed']
  vi.stubEnv('SANDBOX_PROVIDER', provider)
  vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', JSON.stringify(overrides))
  vi.stubEnv('GITHUB_TOKEN', options.anonymous ? undefined : config.github.token)
  vi.stubEnv('ANTHROPIC_GITHUB_READ_TOKEN', options.cloneToken)
  vi.stubEnv('ANTHROPIC_AGENT_ID', mount.agent)
  vi.stubEnv('ANTHROPIC_ENVIRONMENT_ID', mount.environment_id)
  if (options.missing) vi.stubEnv(options.missing, undefined)
  if (options.appTokens)
    return makeTestConfig({ github: { app: { id: '123', privateKey: 'fixture' } } })
  return options.anonymous ? makeTestConfig({ github: {} }) : config
}

export function begin(options: Options = {}) {
  const selected = configure(options)
  const http = transport(options)
  const slack = feedback(options)
  const resolve = configuredProvider(selected, undefined, { tokens: options.appTokens })
  let resolved: ReturnType<typeof resolve> | undefined
  function provider(id: string) {
    resolved = resolve(id)
    return resolved
  }
  function result() {
    if (!resolved) throw new Error('No provider')
    return resolved.result(session)
  }
  const opening = openSandboxConversation(
    { ...slack, provider, logger: recordingLogger().logger },
    { channelId, repo, prompt },
    target,
    Promise.resolve(),
  )
  const routes = () => http.calls.map(c => c.route)
  function checkWire() {
    expect(http.early).toEqual([])
    expect(routes()[0]).toBe('GET ' + head)
    for (const { headers, body, route } of [...http.calls.slice(1), ...http.reads]) {
      if (route.startsWith('POST ')) expect(headers.get('content-type')).toMatch(jsonType)
      expect(headers.get('anthropic-beta')).toBe('managed-agents-2026-04-01')
      expect(headers.get('anthropic-version')).toBe('2023-06-01')
      expect(headers.get('x-api-key')).toBe(config.anthropic.apiKey)
      expect(headers.has('authorization')).toBe(false)
      for (const secret of [config.anthropic.apiKey, config.github.token!])
        expect(JSON.stringify(body ?? {})).not.toContain(secret)
    }
  }
  function unpublished(reason: RegExp) {
    slack.anchored(!options.missing && !options.selection?.startsWith('docker'))
    expect(slack.publications).toHaveLength(0)
    expect(slack.state()).toEqual([false, false])
    for (const edit of slack.edits)
      for (const field of edit.fields) expect(field).not.toContain('Run complete.')
    const post = slack.posts[0]!
    const last = slack.edits.at(-1)?.fields ?? [post.text, post.blocks[0]!.text.text]
    for (const field of last) expect(field).toMatch(reason)
  }
  return { ...http, ...slack, opening, result, routes, checkWire, unpublished }
}

export async function open(options: Options = {}) {
  const run = begin(options)
  return { ...run, outcome: await run.opening }
}
