import type { SkillRuntime } from '../../skills.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isClassifyPrompt, recordingLogger } from '@learnn/session/test-utils'
import { setTariff } from '@learnn/session'
import {
  boundChannel,
  FakeConversationPublisher,
  FakeQuestionPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { compose } from '../../compose.js'
import { routeChat } from '../../chat.js'
import { createWorker } from '../worker.js'
import type { QueueMessage } from '../queue.js'
import { InMemoryStopStore } from '../../runner/stop.js'

const base = makeTestConfig()
const config = makeTestConfig({
  channels: [
    { ...boundChannel(base), allowlist: ['U_HUMAN'] },
    { channelId: 'C_CHAT_ONLY', allowlist: ['U_HUMAN'], admins: [] },
  ],
  commandAllowlist: ['U_HUMAN'],
})
const { channelId } = boundChannel(config)
const { model } = config.anthropic
const context = { getRemainingTimeInMillis: () => 600_000 }
const noSkills: SkillRuntime = {
  skills: { runnable: [], errors: [] },
  executor: { run: async () => ({ status: 'failed', output: '', reason: 'open_failed' }) },
}

const sqs = (...messages: QueueMessage[]) => ({
  Records: messages.map(m => ({ body: JSON.stringify(m) })) as never,
})
const mention = (eventId: string, text = 'hello'): QueueMessage => ({
  kind: 'message',
  source: 'app_mention',
  message: makeChannelMessage({ eventId, threadTs: '1.1', text }),
})

describe.skipIf(!testEndpoint())('worker on DynamoDB Local', () => {
  let drop: () => Promise<void>
  let publisher: FakeConversationPublisher
  let questions: FakeQuestionPublisher
  let worker: ReturnType<typeof createWorker>
  let stops: InMemoryStopStore

  beforeEach(async () => {
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      if (path === `/v1/models/${model}`)
        return Response.json({ id: model, max_input_tokens: 100_000 })
      if (path.endsWith('/commits/HEAD')) return Response.json({ sha: 'a'.repeat(40) })
      if (path === '/v1/messages/count_tokens') return Response.json({ input_tokens: 10 })
      if (path !== '/v1/messages') return Response.json({}, { status: 400 })
      const body = (await request.json()) as { messages: { content: string }[] }
      const classify = isClassifyPrompt(body.messages[0]?.content ?? '')
      return Response.json({
        content: [
          {
            type: 'text',
            text: classify ? '{"verdict":"answerable","confidence":"high"}' : 'Hello',
          },
        ],
        usage: { input_tokens: 4, output_tokens: 2 },
      })
    })
    const t = await openTestTable()
    drop = t.drop
    const ports = createStoragePorts(t.table)
    await setTariff(ports.session, model, {
      inputMicroPerToken: 10_000,
      outputMicroPerToken: 20_000,
    })
    questions = new FakeQuestionPublisher()
    publisher = Object.assign(new FakeConversationPublisher(), {
      postQuestion: questions.postQuestion.bind(questions),
      resolveQuestion: questions.resolveQuestion.bind(questions),
      postEphemeral: questions.postEphemeral.bind(questions),
    })
    const chat = { publisher, progress: recordingProgress().progress }
    const core = await compose(config, recordingLogger().logger, routeChat({ slack: chat }), {
      storage: () => ({ ports, dataDir: '/tmp' }),
      runtime: () => noSkills,
      recovery: false,
    })
    stops = new InMemoryStopStore()
    worker = createWorker({
      ...core,
      rawEvents: ports.slack.rawEvents,
      chat,
      runner: { stops, isDockerPi: () => true },
    })
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await drop()
  })

  it('answers a queued mention in its thread (AC4)', async () => {
    await worker(sqs(mention('Ev1')), context)
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]).toMatchObject({ channelId, threadTs: '1.1' })
  })

  it('does not send chat-only job controls to the runner', async () => {
    const message = makeChannelMessage({
      channelId: 'C_CHAT_ONLY',
      eventId: 'Ev-chat-stop',
      threadTs: '1.1',
      text: 'stop',
    })
    await worker(sqs({ kind: 'message', source: 'app_mention', message }), context)
    expect.soft(await stops.pending()).toEqual([])
    expect(publisher.replies.at(-1)?.text).toContain('configure a repository')
  })

  it('a redelivered message gives one reply', async () => {
    await worker(sqs(mention('Ev1')), context)
    await worker(sqs(mention('Ev1')), context)
    expect(publisher.replies).toHaveLength(1)
  })

  it('fails the invocation when the run fails, so SQS redelivers', async () => {
    publisher.nextError = new Error('slack down')
    await expect(worker(sqs(mention('Ev2')), context)).rejects.toThrow('slack down')
  })

  it('ignores a thread reply when the thread is not active', async () => {
    await worker(
      sqs({
        kind: 'message',
        source: 'thread_reply',
        message: makeChannelMessage({ eventId: 'Ev3', threadTs: '9.9', text: 'chatter' }),
      }),
      context,
    )
    expect(publisher.replies).toEqual([])
  })

  it('answers a skill run with an explicit unavailable reply and starts nothing (T-7)', async () => {
    await worker(sqs(mention('Ev4', 'run nothing: x')), context)
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toMatch(/isn't available/)
  })

  it('asks the chat user of a console handoff in their thread (#155 AC2)', async () => {
    const expiresAt = Date.now() + 60_000
    const confirmation = {
      teamId: 'T1',
      userId: 'U_HUMAN',
      channelId,
      threadTs: '1.1',
      tokenId: 't-1',
      email: 'ada@example.com',
      expiresAt,
    }
    await worker(sqs({ kind: 'link-confirmation', confirmation }), context)
    expect(questions.posts).toHaveLength(1)
    expect(questions.posts[0]).toMatchObject({ channelId, threadTs: '1.1' })
    expect(questions.posts[0]?.prompt).toContain('ada@example.com')
  })
})
