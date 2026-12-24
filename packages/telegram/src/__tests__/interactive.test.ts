import { describe, expect, it } from 'vitest'
import { type ChannelAnswer } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { TelegramApi } from '../api.js'
import { TelegramQuestionPublisher } from '../publish/questions.js'
import { TelegramResultPublisher } from '../publish/results.js'
import { TelegramProgressSink } from '../publish/progress.js'
import { createCallbackHandler } from '../interactions.js'
import { FakeTelegram } from '../test-utils/index.js'

function setup() {
  const fake = new FakeTelegram()
  const { threads, questions: options } = openSqliteStorage().ports.telegram
  const api = new TelegramApi({ token: '1:t', fetch: fake.fetch, now: () => 0 })
  const sleeps: number[] = []
  const clock = { t: 0 }
  const sleep = async (ms: number) => {
    sleeps.push(ms)
    clock.t += ms
  }
  const alerts = new Map<string, string>()
  const questions = new TelegramQuestionPublisher(api, threads, {
    questions: options,
    alerts,
    sleep,
    now: () => clock.t,
  })
  return { fake, options, threads, api, questions, alerts, sleeps, clock, sleep }
}

describe('questions', () => {
  it('posts an inline keyboard and resolves the choice back through the broker', async () => {
    const t = setup()
    const id = await t.questions.postQuestion({
      channelId: '-100',
      threadTs: '40',
      questionId: 12,
      prompt: 'Which <env>?',
      options: ['staging', 'production'],
    })
    const sent = t.fake.callsOf('sendMessage')[0]!.params
    expect(sent['text']).toBe('Which &lt;env&gt;?')
    expect(sent['reply_markup']).toEqual({
      inline_keyboard: [
        [{ text: 'staging', callback_data: 'q:12:0' }],
        [{ text: 'production', callback_data: 'q:12:1' }],
      ],
    })

    const answers: ChannelAnswer[] = []
    const handle = createCallbackHandler({
      api: t.api,
      questions: t.options,
      alerts: t.alerts,
      answers: {
        resolve: a => void answers.push(a),
        respond: async (a, _o) =>
          t.questions.resolveQuestion(a.channelId, a.messageTs, 'Which <env>?', a.option),
      },
    })
    await handle({
      id: 'cb1',
      from: { id: 7 },
      data: 'q:12:1',
      message: { message_id: Number(id), chat: { id: -100 } },
    })
    expect(answers).toEqual([
      {
        teamId: 'telegram',
        channelId: '-100',
        userId: '7',
        questionId: 12,
        option: 'production',
        actionKey: 'cb1',
        messageTs: id,
      },
    ])
    const edit = t.fake.callsOf('editMessageText')[0]!.params
    expect(edit['text']).toContain('production')
    expect(edit['reply_markup']).toEqual({ inline_keyboard: [] })
    expect(t.fake.callsOf('answerCallbackQuery')).toHaveLength(1)
  })

  it('alerts a refused answerer through answerCallbackQuery, exactly once', async () => {
    const t = setup()
    const id = await t.questions.postQuestion({
      channelId: '-100',
      threadTs: '40',
      questionId: 3,
      prompt: 'p',
      options: ['a'],
    })
    const handle = createCallbackHandler({
      api: t.api,
      questions: t.options,
      alerts: t.alerts,
      answers: {
        resolve: () => 'refused',
        respond: async a => t.questions.postEphemeral(a.channelId, a.userId, '40', 'not allowed'),
      },
    })
    await handle({
      id: 'cb9',
      from: { id: 8 },
      data: 'q:3:0',
      message: { message_id: Number(id), chat: { id: -100 } },
    })
    const calls = t.fake.callsOf('answerCallbackQuery')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.params).toMatchObject({
      callback_query_id: 'cb9',
      text: 'not allowed',
      show_alert: true,
    })
  })

  it('waits for the durable outcome before showing its effects', async () => {
    const t = setup()
    const id = await t.questions.postQuestion({
      channelId: '-100',
      threadTs: '40',
      questionId: 3,
      prompt: 'p',
      options: ['a'],
    })
    const outcomes: unknown[] = []
    const callback = (resolve: () => Promise<unknown>) =>
      createCallbackHandler({
        api: t.api,
        questions: t.options,
        alerts: t.alerts,
        answers: { resolve, respond: async (_, outcome) => void outcomes.push(outcome) },
      })({
        id: 'cb1',
        from: { id: 7 },
        data: 'q:3:0',
        message: { message_id: Number(id), chat: { id: -100 } },
      })
    await callback(async () => 'refused')
    expect(outcomes).toEqual(['refused'])
    await expect(callback(() => Promise.reject(new Error('store down')))).rejects.toThrow(
      'store down',
    )
    expect(outcomes).toHaveLength(1)
  })

  it('ignores a callback that is not one of our question buttons', async () => {
    const t = setup()
    const handle = createCallbackHandler({
      api: t.api,
      questions: t.options,
      alerts: t.alerts,
      answers: { resolve: () => 1, respond: async () => {} },
    })
    await handle({
      id: 'x',
      from: { id: 1 },
      data: 'other',
      message: { message_id: 1, chat: { id: 1 } },
    })
    expect(t.fake.callsOf('answerCallbackQuery')).toHaveLength(1)
  })
})

describe('results', () => {
  it('posts chunked text then each file as a document in the same chain', async () => {
    const t = setup()
    const results = new TelegramResultPublisher(
      t.api,
      new (await import('../publish/conversation.js')).TelegramConversationPublisher(
        t.api,
        t.threads,
        t.sleep,
        () => t.clock.t,
      ),
    )
    const text = Array.from({ length: 400 }, (_, i) => `row ${i} ${'z'.repeat(20)}`).join('\n')
    await results.publishResult({
      channelId: '-100',
      threadTs: '40',
      text,
      files: [
        { name: 'a.md', content: '# a' },
        { name: 'b.txt', content: 'b' },
      ],
    })
    expect(t.fake.callsOf('sendMessage').length).toBeGreaterThan(1)
    const docs = t.fake.callsOf('sendDocument')
    expect(docs.map(d => d.files[0]?.name)).toEqual(['a.md', 'b.txt'])
    expect(JSON.parse(String(docs[0]?.params['reply_parameters']))).toMatchObject({
      message_id: 40,
    })
  })

  it('marks an upload failure after the text as posted', async () => {
    const t = setup()
    const conv = new (await import('../publish/conversation.js')).TelegramConversationPublisher(
      t.api,
      t.threads,
      t.sleep,
      () => t.clock.t,
    )
    t.fake.script('sendDocument', {
      status: 400,
      body: { ok: false, error_code: 400, description: 'bad' },
    })
    const error = await new TelegramResultPublisher(t.api, conv)
      .publishResult({
        channelId: '-100',
        threadTs: '40',
        text: 'done',
        files: [{ name: 'a', content: 'x' }],
      })
      .catch((e: unknown) => e)
    expect(error).toMatchObject({ posted: true })
  })
})

describe('progress', () => {
  const target = { channelId: '-100', threadTs: '40' }

  it('opens one message and edits it in place, throttled per chat', async () => {
    const t = setup()
    const sink = new TelegramProgressSink(t.api, t.threads, {
      sleep: t.sleep,
      now: () => t.clock.t,
      intervalMs: 3000,
    })
    const id = await sink.open(target, 'working')
    await sink.update(target, id, 'step 1')
    await sink.update(target, id, 'step 2')
    expect(t.fake.callsOf('editMessageText')).toHaveLength(2)
    expect(t.sleeps).toEqual([3000, 3000])
  })

  it('tolerates a deleted or unchanged progress message and honours retry_after', async () => {
    const t = setup()
    const sink = new TelegramProgressSink(t.api, t.threads, {
      sleep: t.sleep,
      now: () => t.clock.t,
      intervalMs: 0,
    })
    t.fake.script('editMessageText', {
      status: 400,
      body: { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' },
    })
    expect(await sink.update(target, '1', 'x')).toBe(false)
    t.fake.script('editMessageText', {
      status: 400,
      body: { ok: false, error_code: 400, description: 'Bad Request: message is not modified' },
    })
    await expect(sink.update(target, '1', 'x')).resolves.toBeUndefined()
    t.fake.script('editMessageText', {
      status: 429,
      body: { ok: false, error_code: 429, parameters: { retry_after: 4 } },
    })
    await sink.update(target, '1', 'x')
    expect(t.sleeps).toContain(4000)
  })

  it('keeps the latest output when the text exceeds one message', async () => {
    const t = setup()
    const sink = new TelegramProgressSink(t.api, t.threads, {
      sleep: t.sleep,
      now: () => t.clock.t,
      intervalMs: 0,
    })
    await sink.open(target, 'a'.repeat(5000) + 'END')
    const text = String(t.fake.callsOf('sendMessage')[0]?.params['text'])
    expect(text.length).toBeLessThanOrEqual(4096)
    expect(text.endsWith('END')).toBe(true)
  })
})
