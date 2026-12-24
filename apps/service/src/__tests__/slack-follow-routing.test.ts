import { expect, it, onTestFinished, vi } from 'vitest'
import {
  presentInputQueued,
  presentUnauthorized,
  presentUnauthorizedCommand,
} from '@learnn/collaboration'
import { jobKey, setLimit, setTariff } from '@learnn/session'
import { isClassifyPrompt, recordingLogger } from '@learnn/session/test-utils'
import type { ChannelMessage } from '@learnn/shared'
import {
  boundChannel,
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { toMrkdwn } from '@learnn/slack'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'
import { RunControl } from '../lambda/continuation.js'
import type { QueueMessage } from '../lambda/queue.js'
import { createWorker } from '../lambda/worker.js'

const origin = Date.parse('2026-03-10T10:00:00Z')
const hour = 3_600_000
const ts = (offset: number) => ((origin + offset) / 1000).toFixed(6)
const root = makeChannelMessage({ addressed: true, ts: ts(0), text: 'skills' })
const thread = { teamId: root.teamId, channelId: root.channelId, threadTs: root.ts }
const reply = (offset: number, overrides: Partial<ChannelMessage> = {}) =>
  makeChannelMessage({
    ...thread,
    addressed: false,
    eventId: `Ev-${offset}`,
    userId: 'U_NEW',
    ts: ts(offset),
    text: 'The threshold was 30.',
    ...overrides,
  })

async function setup() {
  const { ports, close } = openSqliteStorage()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(origin + 10_000)
  onTestFinished(async () => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    await close()
  })
  const base = makeTestConfig()
  const config = makeTestConfig({
    channels: [
      { ...boundChannel(base), allowlist: [root.userId, 'U_NEW', base.channel.botUserId] },
    ],
    commandAllowlist: [root.userId],
    slackThreadFollowHours: 1,
  })
  const { model } = config.anthropic
  await setTariff(ports.session, model, { inputMicroPerToken: 1, outputMicroPerToken: 2 })
  const generations: Request[] = []
  const modelReply = vi.fn(async (_request: Request) => '{"decision":"silent"}')
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname
    if (path === `/v1/models/${model}`)
      return Response.json({ id: model, max_input_tokens: 100_000 })
    if (path === '/v1/messages/count_tokens') return Response.json({ input_tokens: 10 })
    if (path !== '/v1/messages') throw new Error(`Unexpected request: ${path}`)
    generations.push(request)
    const body = (await request.json()) as { messages: { content: string }[] }
    const text = isClassifyPrompt(body.messages[0]?.content ?? '')
      ? '{"verdict":"answerable","confidence":"high"}'
      : await modelReply(request)
    return Response.json({
      content: [{ type: 'text', text }],
      usage: { input_tokens: 10, output_tokens: 2 },
    })
  })
  const publisher = new FakeConversationPublisher()
  const { progress, posts, updates } = recordingProgress()
  const chat = { publisher, progress }
  const run = vi.fn(async () => ({ status: 'failed', output: '', reason: 'open_failed' }) as const)
  const core = await compose(config, recordingLogger().logger, routeChat({ slack: chat }), {
    storage: () => ({ ports, dataDir: '/tmp' }),
    runtime: { skills: { runnable: [], errors: [] }, executor: { run } },
    recovery: false,
  })
  const send = async (message: ChannelMessage) => {
    if (message.addressed === false && !(await core.hooks.isActiveThread(message))) return
    await core.dispatch(message, () => publisher.addReaction(message.channelId, message.ts, 'eyes'))
  }
  return { core, ports, chat, publisher, posts, updates, run, generations, modelReply, send }
}

it('ignores plain Slack chatter before an authorized mention and preserves direct access refusals', async () => {
  const { send, generations, publisher } = await setup()
  await send(reply(1000))
  expect(publisher.replies).toEqual([])
  await send(reply(2000, { addressed: true, userId: 'U_DENIED' }))
  await send(reply(3000))
  expect(publisher.replies).toEqual([
    { channelId: root.channelId, threadTs: root.ts, text: presentUnauthorized() },
  ])
  expect(publisher.reactions).toEqual([])
  expect(generations).toEqual([])
})

it('preserves direct Slack handling if the follow store is unavailable', async () => {
  const { send, ports, publisher } = await setup()
  vi.spyOn(ports.collaboration.inputs, 'recordMention').mockRejectedValueOnce(new Error('down'))
  await send(root)
  expect(publisher.replies[0]?.text).toMatch(/runnable skills/i)
  expect(publisher.reactions).toHaveLength(1)
})

it('follows from the root mention send time, expires at the boundary, and renews on a refused reply command', async () => {
  const { send, core, publisher, generations } = await setup()
  await send(root)
  expect(publisher.replies[0]?.text).toMatch(/runnable skills/i)
  expect(generations).toEqual([])

  vi.setSystemTime(origin + hour - 1)
  expect.soft(await core.hooks.isActiveThread(reply(hour - 1))).toBe(true)
  vi.setSystemTime(origin + hour)
  expect.soft(await core.hooks.isActiveThread(reply(hour, { userId: root.userId }))).toBe(false)

  vi.setSystemTime(origin + hour + 2000)
  await send(reply(hour + 1000, { addressed: true, text: 'stop' }))
  expect(publisher.replies.at(-1)?.text).toBe(presentUnauthorizedCommand())
  expect(generations).toEqual([])
  expect.soft(await core.hooks.isActiveThread(reply(hour + 2000))).toBe(true)
  expect.soft(await core.hooks.isActiveThread(reply(hour + 500))).toBe(false)
})

it.each([false, true])(
  'evaluates a reply when renewal is delivered first: %s',
  async earlyRenewal => {
    const { send, generations } = await setup()
    await send(root)
    const renewal = reply(2000, { addressed: true, text: 'skills' })
    if (earlyRenewal) await send(renewal)
    await send(reply(1000))
    if (!earlyRenewal) await send(renewal)
    expect(generations).toHaveLength(1)
  },
)

it('posts a useful correction once for a new speaker, with literal Slack markup and no other work', async () => {
  const { send, ports, publisher, posts, updates, run, generations, modelReply } = await setup()
  await ports.collaboration.inputs.recordMention(thread, origin)
  modelReply.mockResolvedValue('{"decision":"reply","text":"Use <@U_NEW> & port 443."}')

  const message = reply(1000, { hasAttachments: true })
  await send(message)
  await send(message)

  expect.soft(generations).toHaveLength(1)
  expect(publisher.replies.map(r => ({ ...r, text: toMrkdwn(r.text) }))).toEqual([
    { channelId: root.channelId, threadTs: root.ts, text: 'Use &lt;@U_NEW&gt; &amp; port 443.' },
  ])
  expect(publisher.reactions).toEqual([])
  expect(posts).toEqual([])
  expect(updates).toEqual([])
  expect(run).not.toHaveBeenCalled()
  expect(await ports.collaboration.pendingInputs.takeNext(thread)).toBeUndefined()
})

it('stays visibly silent for ordinary chatter, a budget refusal, and ineligible replies in a followed thread', async () => {
  const { send, core, ports, publisher, posts, updates, run, generations } = await setup()
  await send(root)
  await ports.collaboration.inputs.recordMention(thread, origin)
  publisher.replies.length = 0
  publisher.reactions.length = 0

  await send(reply(1000, { text: 'Thanks!', userId: root.userId }))
  for (const ineligible of [
    reply(2000, { userId: 'U_DENIED' }),
    reply(3000, { userId: 'U_BOT' }),
    reply(4000, { text: '// team only', userId: root.userId }),
  ]) {
    expect.soft(await core.hooks.isActiveThread(ineligible)).toBe(false)
    await send(ineligible)
  }
  await setLimit(ports.session, 'run', 0)
  await send(reply(5000, { userId: root.userId }))

  expect.soft(generations).toHaveLength(1)
  expect.soft(publisher.replies).toEqual([])
  expect(publisher.reactions).toEqual([])
  expect(posts).toEqual([])
  expect(updates).toEqual([])
  expect(run).not.toHaveBeenCalled()
})

it('preserves ordinary command and active-job queue handling before passive usefulness', async () => {
  const { send, ports, core, publisher, generations } = await setup()
  await send(root)
  await ports.collaboration.inputs.recordMention(thread, origin)
  const command = reply(1000, { text: 'status', userId: root.userId })
  await send(command)
  expect(publisher.replies.at(-1)?.text).toMatch(/Conversation status/)

  core.jobControl.jobs.set(jobKey(thread), {
    status: 'open',
    blocks: [],
    activeRunId: 'active-run',
    queuedInputs: [],
  })
  const input = reply(2000, { userId: root.userId })
  await send(input)
  expect(publisher.replies.at(-1)?.text).toBe(presentInputQueued())
  expect(publisher.reactions.slice(-2).map(reaction => reaction.ts)).toEqual([command.ts, input.ts])
  expect(generations).toEqual([])
})

it('cancels a passive Lambda deadline without a reaction, stop, continuation or late reply', async () => {
  const { core, ports, chat, publisher, posts, updates, modelReply, generations, send } =
    await setup()
  await send(root)
  await ports.collaboration.inputs.recordMention(thread, origin)
  publisher.replies.length = 0
  publisher.reactions.length = 0
  const release = Promise.withResolvers<string>()
  modelReply.mockImplementation(() => release.promise)
  const control = new RunControl({ checkpoints: ports.execution.runCheckpoints })
  const begin = vi.spyOn(control, 'begin')
  const queue = { send: vi.fn(async () => {}) }
  const stop = vi.fn(async () => {})
  const worker = createWorker({
    ...core,
    rawEvents: ports.slack.rawEvents,
    chat,
    continuation: { control, queue },
    marginMs: 100,
    stop,
  })
  const queued: QueueMessage = {
    kind: 'message',
    source: 'thread_reply',
    message: reply(1000, { userId: root.userId }),
  }
  const event = { Records: [{ body: JSON.stringify(queued) }] as never }
  const finished = vi.fn()
  const running = worker(event, { getRemainingTimeInMillis: () => 150 }).then(finished)

  await vi.advanceTimersByTimeAsync(0)
  expect.soft(modelReply).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(150)
  expect.soft(finished).toHaveBeenCalledOnce()
  expect.soft(generations.at(-1)?.signal.aborted).toBe(true)

  release.resolve('{"decision":"reply","text":"Too late"}')
  await running
  await vi.advanceTimersByTimeAsync(0)
  expect.soft(stop).not.toHaveBeenCalled()
  expect.soft(begin).not.toHaveBeenCalled()
  expect(queue.send).not.toHaveBeenCalled()
  expect.soft(publisher.reactions).toEqual([])
  expect(publisher.replies).toEqual([])
  expect(posts).toEqual([])
  expect(updates).toEqual([])
})
