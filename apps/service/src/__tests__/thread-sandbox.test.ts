import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import { jobKey, RealAnthropicClient } from '@learnn/session'
import { scriptCoordinator } from '@learnn/session/test-utils'
import { createLogger, plainText } from '@learnn/shared'
import {
  FakeConversationPublisher,
  FakeQuestionPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { normalizeBlockAction, receiveBlockAction } from '@learnn/slack'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'
import { RunControl } from '../lambda/continuation.js'
import { continueRun, stopCheckpointed } from '../lambda/continue.js'

const channelId = 'C_MANY'
const threadTs = '1700000000.000100'
const { teamId } = makeChannelMessage()
const key = jobKey({ teamId, channelId, threadTs })
const root = 'https://api.anthropic.com/v1/sessions'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

/** The Managed Agents API: every message is answered at once and the session goes idle. */
function sessionsApi() {
  const sessions = new Map<string, { id: string; type: string }[]>()
  const refused = new Map<string, number>()
  const content = (text: string) => [{ type: 'text', text }]
  const answer = (
    id: string,
    body: { events: { type: string; content?: { text: string }[] }[] },
  ) => {
    const events = sessions.get(id)!
    const add = (event: { type: string }) => events.push({ id: `${id}-${events.length}`, ...event })
    for (const event of body.events) {
      add(event)
      if (event.type === 'user.interrupt')
        add({ type: 'session.status_idle', stop_reason: { type: 'end_turn' } } as never)
      if (event.type !== 'user.message') continue
      const n = events.filter(e => e.type === 'user.message').length
      add({ type: 'session.status_running' })
      add({ type: 'agent.message', content: content(`${id} answer ${n}`) } as never)
      add({ type: 'session.status_idle', stop_reason: { type: 'end_turn' } } as never)
    }
  }
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (!url.startsWith(root)) throw new Error(`unexpected ${url}`)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (url === root) {
      const id = `sesn_${sessions.size + 1}`
      sessions.set(id, [])
      return Response.json({ id })
    }
    const id = url.slice(root.length + 1).split('/')[0]!
    if (init?.method !== 'POST') return Response.json({ data: sessions.get(id), next_page: null })
    if (refused.has(id)) return Response.json({}, { status: refused.get(id)! })
    answer(id, body)
    return Response.json({})
  }
  /** What each session was asked, in order. */
  const asked = () =>
    [...sessions].map(([, events]) =>
      events
        .filter(e => e.type === 'user.message')
        .map(e => (e as unknown as { content: { text: string }[] }).content[0]!.text),
    )
  return { fetch, asked, refuse: (id: string) => refused.set(id, 404) }
}

async function wire(prepare: (ports: ReturnType<typeof sqlitePorts>) => void = () => {}) {
  for (const name of ['SANDBOX_PROVIDER', 'ANTHROPIC_AGENT_ID', 'ANTHROPIC_ENVIRONMENT_ID'])
    vi.stubEnv(name, undefined)
  const api = sessionsApi()
  vi.stubGlobal('fetch', api.fetch)
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const ports = sqlitePorts(db)
  prepare(ports)
  const config = makeTestConfig({
    github: { app: { id: '1', privateKey: 'fixture' } },
    commandAllowlist: ['U_HUMAN'],
    channels: [{ channelId, allowlist: ['U_HUMAN'], admins: [] }],
  })
  await ports.config.putEnvironment({
    ...{ id: 'env', name: 'Env', agent: 'managed-agents', provider: 'anthropic' },
    ...{ model: config.anthropic.model, setupScript: 'make setup', variables: [] },
  })
  await ports.config.setOrgDefaultEnvironment('env')
  await ports.config.putChannelDefaults({ channelId, repos: ['org/web'], defaultRepo: 'org/web' })
  const coordinator = scriptCoordinator({
    verdict: { verdict: 'needs-sandbox', confidence: 'high' },
  })
  vi.spyOn(RealAnthropicClient.prototype, 'complete').mockImplementation(
    coordinator.complete.bind(coordinator),
  )
  const publisher = new FakeConversationPublisher()
  const slack = recordingProgress()
  const client = {
    publisher: Object.assign(new FakeQuestionPublisher(), {
      addReaction: async () => {},
      publishInThread: publisher.publishInThread.bind(publisher),
    }),
    progress: slack.progress,
  }
  const control = new RunControl({ checkpoints: ports.execution.runCheckpoints, pollMs: 1 })
  const worker = () =>
    compose(config, createLogger('silent'), routeChat({ slack: client }), {
      env: {
        SANDBOX_PROVIDER: 'managed-agents',
        ANTHROPIC_AGENT_ID: 'agent',
        ANTHROPIC_ENVIRONMENT_ID: 'env',
      },
      continuation: control,
      sandboxBusy: thread => control.isBusy(thread, 60_000),
      githubTokens: new FakeInstallationTokenProvider({ ok: true, value: 'fixture' }),
      storage: () => ({ ports, dataDir: '/tmp' }),
      checkout: async () => ({
        ...{ commit: 'a'.repeat(40), githubTracker: false, adoption: '' },
        skills: { runnable: [], errors: [] },
      }),
      recovery: false,
    })
  const core = await worker()
  let n = 0
  const say = async (text: string, deadlineAt = Number.POSITIVE_INFINITY) => {
    const message = makeChannelMessage({
      ...{ channelId, threadTs, text, addressed: true },
      eventId: `Ev-${++n}`,
      ts: `1700000001.00000${n}`,
    })
    control.begin({ message, deadlineAt })
    await core.dispatch(message)
    return message
  }
  /** Confirms the thread's `close` on another worker, frozen by Lambda as soon as it returns. */
  const confirmClose = async () => {
    const action = normalizeBlockAction({
      ...{ team: { id: teamId }, user: { id: 'U_HUMAN' }, channel: { id: channelId } },
      container: { message_ts: 'q-1' },
      actions: [
        {
          ...{
            action_id: `question:${client.publisher.posts[0]!.questionId}:0`,
            value: 'Close job',
          },
          action_ts: '9.1',
        },
      ],
    })!
    const replies = publisher.replies.length
    await receiveBlockAction((await worker()).hooks.questionActions, action, async () => {})
    return publisher.replies
      .slice(replies)
      .map(r => r.text)
      .join('\n')
  }
  const said = () => plainText(JSON.stringify([publisher.replies, slack.posts, slack.updates]))
  return {
    api,
    say,
    said,
    confirmClose,
    sandbox: () => ports.execution.threadSandboxes.get(key),
    worker,
    control,
    chat: client,
  }
}

it('the next request continues the session; a refused one is replaced with the thread context', async () => {
  const { api, say, sandbox } = await wire()
  await say('fix the login')
  await say('now add a test')
  expect(api.asked()).toEqual([[expect.stringContaining('fix the login'), 'now add a test']])
  expect(await sandbox()).toMatchObject({ sandboxId: 'sesn_1', state: 'idle', cursor: 'sesn_1-7' })

  api.refuse('sesn_1')
  await say('and ship it')
  const [, [replaced]] = api.asked() as [string[], string[]]
  for (const part of ['make setup', 'fix the login', 'sesn_1 answer 2', 'and ship it'])
    expect(replaced).toContain(part)
  expect(await sandbox()).toMatchObject({ sandboxId: 'sesn_2', state: 'idle' })
})

async function handOver({ api, say }: Awaited<ReturnType<typeof wire>>) {
  const { fetch } = api
  // The session is still working when the invocation ends.
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    const response = await fetch(...args)
    if (args[1]?.method === 'POST') return response
    const { data } = (await response.json()) as { data: { type: string }[] }
    return Response.json({ data: data.filter(e => e.type !== 'session.status_idle') })
  })
  const message = await say('fix the login', 0)
  vi.stubGlobal('fetch', fetch)
  return message
}

it('a request while a run is handed over starts nothing', async () => {
  const run = await wire()
  const { api, say, said, sandbox } = run
  await handOver(run)
  expect(await sandbox()).toMatchObject({ state: 'active' })
  await say('now add a test')
  expect(api.asked()).toEqual([[expect.stringContaining('fix the login')]])
  expect(said()).toContain("isn't ready")
})

// This transport answers every request with text only. A successful step needs server evidence.
it.each(['stop', 'close'])(
  'attempts one capture of the idle session on %s and reports unverified work',
  async command => {
    const { api, say, said, confirmClose, sandbox } = await wire()
    await say('fix the login')
    await say('now add a test')
    expect(api.asked()[0]).toHaveLength(2)
    await say(command)
    if (command === 'close') await confirmClose()
    expect(await sandbox()).toMatchObject({ state: 'stopped' })
    expect(api.asked()[0]).toEqual([
      expect.stringContaining('fix the login'),
      'now add a test',
      expect.stringContaining('/mnt/session/outputs/'),
    ])
    expect(said().match(/not saved as a patch/g)).toHaveLength(1)
  },
)

it.each(['stop', 'run cap'])(
  'captures a handed-over session once on %s from a new worker',
  async reason => {
    const run = await wire()
    const { api, control, chat, sandbox, said } = run
    const message = await handOver(run)
    expect(await sandbox()).toMatchObject({ state: 'active' })
    expect(api.asked()[0]).toHaveLength(1)
    const { resume, sandboxes } = await run.worker()
    const { runId, continuation: n, startedAt } = control.yielded!
    const deps = {
      resume,
      sandboxes,
      control,
      chat,
      queue: { send: async () => {} },
      maxRunMs: 1000,
      now: () => startedAt + 1001,
    }
    const stop = () =>
      reason === 'stop'
        ? stopCheckpointed(deps, message)
        : continueRun(deps, { kind: 'continue', message, runId, n }, 60_000)
    await stop()
    await stop()
    expect(await sandbox()).toMatchObject({ state: 'stopped' })
    expect(api.asked()[0]).toEqual([
      expect.stringContaining('fix the login'),
      expect.stringContaining('/mnt/session/outputs/'),
    ])
    expect(said().match(/not saved as a patch/g)).toHaveLength(1)
  },
)

it('captures once when another worker confirms close during an idle stop', async () => {
  const { api, say, confirmClose, sandbox, said } = await wire()
  await say('fix the login')
  await say('close')
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  vi.stubGlobal('fetch', async (...args: Parameters<typeof api.fetch>) => {
    if (String(args[1]?.body).includes('/mnt/session/outputs/') && !api.asked()[0]?.[1]) {
      const response = await api.fetch(...args)
      started.resolve()
      await release.promise
      return response
    }
    return api.fetch(...args)
  })
  const stopping = say('stop')
  await started.promise
  try {
    await confirmClose()
  } finally {
    release.resolve()
    await stopping
  }
  expect(api.asked()[0]).toHaveLength(2)
  expect(said().match(/not saved as a patch/g)).toHaveLength(1)
  expect(await sandbox()).toMatchObject({ state: 'stopped' })
})

it('a close confirmed on another worker ends the idle session before it returns (#165)', async () => {
  const { api, say, confirmClose, sandbox } = await wire(({ execution: { threadSandboxes } }) => {
    const get = threadSandboxes.get.bind(threadSandboxes)
    vi.spyOn(threadSandboxes, 'get').mockImplementation(async thread => {
      await new Promise(done => setTimeout(done, 20))
      return get(thread)
    })
  })
  await say('fix the login')
  await say('close')
  const reply = await confirmClose()
  expect(await sandbox()).toMatchObject({ state: 'stopped' })
  expect(reply).toMatch(/idle sandbox/i)
  await say('now add a test')
  expect(api.asked()).toHaveLength(2)
})

it('a close confirmed on another worker with no session waiting finds no job (#165)', async () => {
  const { say, confirmClose } = await wire()
  await say('fix the login')
  await say('close')
  await say('stop')
  expect(await confirmClose()).toMatch(/no job/)
})

it('a serverless start, where no container runs, does not read the records', async () => {
  let list = vi.fn()
  await wire(ports => {
    list = vi.spyOn(ports.execution.threadSandboxes, 'list')
  })
  expect(list).not.toHaveBeenCalled()
})
