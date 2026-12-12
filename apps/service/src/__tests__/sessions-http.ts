import { afterEach, expect, onTestFinished, vi } from 'vitest'
import { makeTestConfig, openTestDb } from '@learnn/shared/test-utils'
import { recordingLogger } from '@learnn/session/test-utils'
import { openSandboxConversation } from '../../../../packages/session/src/sandbox-conversation.js'
import { BoltProgressSink } from '../../../../packages/slack/src/publish/progress-sink.js'
import { configuredProvider } from '../sandbox.js'
import { publishCompletedRun } from '../sandbox-result.js'

// The workspace export points at dist. Exercise the actual adapter at the checked-out head.
vi.mock('@learnn/execution', () => import('../../../../packages/execution/src/index.js'))

const config = makeTestConfig()
const { channelId, repo } = config.channel
const target = { channelId, threadTs: '1.1' }
export const session = 'sesn_011CZkZAtmR3yMPDzynEDxu7'
const root = 'https://api.anthropic.com/v1/sessions'
const head = 'https://api.github.com/repos/' + repo + '/commits/HEAD'
export const create = 'POST ' + root
export const stream = 'GET ' + root + '/' + session + '/events/stream'
export const send = 'POST ' + root + '/' + session + '/events'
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
  return async (route: string, raw: string) => {
    switch (route) {
      case 'GET ' + head:
        return options.reject === 'head'
          ? rejected()
          : Response.json({ sha: mount.resources[0]!.checkout.sha })
      case create:
        return options.reject === 'create' ? rejected() : Response.json({ id })
      case stream:
        if (options.reject === 'stream') return rejected()
        if (options.reject === 'bodyless')
          return new Response(null, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        // The live stream has no replay. Sending while the handshake is pending loses events.
        await new Promise(resolve => setImmediate(resolve))
        ready = true
        return new Response(events.body, { headers: { 'content-type': 'text/event-stream' } })
      case send:
        return accept(raw)
      default:
        return Response.json({}, { status: 404 })
    }
  }
}

export function transport(options: Options) {
  const calls: { route: string; body: unknown; headers: Headers }[] = []
  const events = eventStream()
  const early: string[] = []
  const respond = responder(options, events, early)
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const route = request.method + ' ' + request.url
    const raw = await request.text()
    calls.push({ route, body: raw ? JSON.parse(raw) : undefined, headers: request.headers })
    if (request.method === 'POST' && !jsonType.test(request.headers.get('content-type') ?? ''))
      return Response.json({}, { status: 415 })
    return respond(route, raw)
  })
  return {
    calls,
    early,
    ...events,
    refuseInput: () => {
      options.reject = 'send'
    },
  }
}

type Payload = { text: string; blocks: { text: { text: string } }[] }
function feedback(options: Options) {
  const db = openTestDb()
  onTestFinished(() => db.close())
  const publishCompleted = vi.fn(publishCompletedRun(db))
  const state = () => [
    !!db.prepare('SELECT 1 FROM manifests WHERE run_id=? AND verified=1').get(session),
    !!db.prepare('SELECT 1 FROM published_results WHERE run_id=?').get(session),
  ]
  const edits: { fields: string[]; state: boolean[] }[] = []
  const slackError = new Error('Slack refused')
  const postMessage = vi.fn(async (_m: Payload) => options.post ?? { ts: '2.1' })
  const update = vi.fn(async (m: Payload) => {
    edits.push({ fields: [m.text, m.blocks[0]!.text.text], state: state() })
    if (options.reject === 'edit' && m.text.includes('partial')) throw slackError
  })
  const app = { client: { chat: { postMessage, update } } } as unknown as ConstructorParameters<
    typeof BoltProgressSink
  >[0]
  function anchored(requireEdit = true) {
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channel: channelId, thread_ts: target.threadTs }),
    )
    if (requireEdit) expect(update).toHaveBeenCalled()
    for (const [m] of update.mock.calls) expect(m).toMatchObject({ channel: channelId, ts: '2.1' })
  }
  return {
    progress: new BoltProgressSink(app),
    publishCompleted,
    edits,
    state,
    anchored,
    postMessage,
    slackError,
  }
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
  vi.stubEnv('ANTHROPIC_AGENT_ID', mount.agent)
  vi.stubEnv('ANTHROPIC_ENVIRONMENT_ID', mount.environment_id)
  if (options.missing) vi.stubEnv(options.missing, undefined)
}

export function begin(options: Options = {}) {
  configure(options)
  const http = transport(options)
  const slack = feedback(options)
  const provider = vi.fn(configuredProvider(config))
  function result() {
    const resolved = provider.mock.results[0]!
    if (resolved.type !== 'return') throw new Error('No provider')
    return resolved.value.result(session)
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
    for (const { headers, body, route } of http.calls.slice(1)) {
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
    expect(slack.publishCompleted).not.toHaveBeenCalled()
    expect(slack.state()).toEqual([false, false])
    for (const edit of slack.edits)
      for (const field of edit.fields) expect(field).not.toContain('Run complete.')
    const post = slack.postMessage.mock.calls[0]![0]
    const last = slack.edits.at(-1)?.fields ?? [post.text, post.blocks[0]!.text.text]
    for (const field of last) expect(field).toMatch(reason)
  }
  return { ...http, ...slack, opening, result, routes, checkWire, unpublished }
}

export async function open(options: Options = {}) {
  const run = begin(options)
  return { ...run, outcome: await run.opening }
}
