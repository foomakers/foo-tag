import { describe, expect, it, onTestFinished } from 'vitest'
import { presentUnauthorized } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { createLogger, type ChannelMessage, type ProviderSettings } from '@learnn/shared'
import {
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
  withChannels,
} from '@learnn/shared/test-utils'
import {
  collaborationStore,
  openTestDb,
  SqliteInputStore,
  SqlitePendingInputs,
  sqlitePorts,
} from '@learnn/storage-sqlite'
import { jobKey } from '../job-key.js'
import { queueKey, ThreadRuns } from '../next-run-input.js'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import type { JobState } from '../stop-resume.js'
import { FakeAnthropicClient, isClassifyPrompt } from '../test-utils/index.js'

const threadTs = '1700000000.000100'
const thread = { teamId: 'T1', channelId: 'C_FOO_TAG', threadTs }
const question = 'What is photosynthesis?'
const verdict = '{"verdict":"answerable","confidence":"high"}'
const settings: ProviderSettings = {
  models: [
    { id: 'claude-a', provider: 'anthropic', effort: true },
    { id: 'gpt-b', provider: 'openai', inputLimit: 1000, effort: true },
  ],
  defaultModel: 'claude-a',
}

function setup(answer: () => string | Promise<string> = () => 'Answer') {
  const db = openTestDb()
  onTestFinished(() => {
    db.close()
  })
  const publisher = new FakeConversationPublisher()
  const anthropic = new FakeAnthropicClient(p => (isClassifyPrompt(p) ? verdict : answer()))
  const inputs = new SqliteInputStore(db)
  const pending = new SqlitePendingInputs(db)
  const { threadSettings: threads } = collaborationStore(db)
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig()),
    allowlist: { isAllowed: () => true },
    inputs,
    runs: new ThreadRuns(pending),
    pending,
    anthropic,
    modelSettings: {
      access: async () => ({ settings, isOn: () => true }),
      threads,
      channels: sqlitePorts(db).config,
    },
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
  }
  let sequence = 0
  const say = (text: string, overrides: Partial<ChannelMessage> = {}) => {
    const n = ++sequence
    const ts = `1700000000.${String(100 + n).padStart(6, '0')}`
    return handleMention(
      deps,
      makeChannelMessage({ text, threadTs, eventId: `Ev${n}`, ts, ...overrides }),
    )
  }
  const saved = (channelId = thread.channelId) =>
    threads.getThreadSettings({ ...thread, channelId })
  return { deps, anthropic, inputs, pending, publisher, say, saved }
}

describe('settings commands in the pipeline', () => {
  it.each(['C_FOO_TAG', 'C_CHAT_ONLY'])(
    'replies once in the thread, with no model call or input, in %s',
    async channelId => {
      const { deps, anthropic, inputs, publisher, say, saved } = setup()
      deps.config.channels.push({ channelId: 'C_CHAT_ONLY', allowlist: [], admins: [] })
      await say('model gpt-b', { channelId })
      expect(publisher.replies).toEqual([
        { channelId, threadTs, text: expect.stringContaining('gpt-b') },
      ])
      expect(anthropic.prompts).toEqual([])
      expect(await inputs.count()).toBe(0)
      expect(await saved(channelId)).toEqual({ model: 'gpt-b' })

      await say(question, { channelId })
      expect(publisher.replies.at(-1)?.text).toBe('Answer')
      expect(anthropic.prompts).toHaveLength(2)
      for (const prompt of anthropic.prompts) expect(prompt).not.toContain('model gpt-b')
    },
  )

  it.each(['model', 'effort', 'effort high', 'model default', 'model gpt-gone'])(
    'handles "%s" without a model call',
    async text => {
      const { anthropic, inputs, publisher, say } = setup()
      await say(text)
      expect(publisher.replies).toHaveLength(1)
      expect(anthropic.prompts).toEqual([])
      expect(await inputs.count()).toBe(0)
    },
  )

  it('applies during an active run instead of queueing', async () => {
    const answering = Promise.withResolvers<void>()
    const release = Promise.withResolvers<string>()
    const { anthropic, inputs, publisher, say, saved } = setup(() => {
      answering.resolve()
      return release.promise
    })
    const running = say(question)
    await Promise.race([answering.promise, running])
    await say('model gpt-b')
    const during = publisher.replies.map(r => r.text)
    const settingsDuring = await saved()
    release.resolve('First')
    await running
    expect(during).toEqual([expect.stringContaining('gpt-b')])
    expect(settingsDuring).toEqual({ model: 'gpt-b' })
    expect(publisher.replies.map(r => r.text)).toEqual([...during, 'First'])
    expect(anthropic.prompts).toHaveLength(2)
    expect(await inputs.count()).toBe(1)
  })

  it('applies with an open sandbox job instead of queueing', async () => {
    const { deps, inputs, pending, publisher, say, saved } = setup()
    const job: JobState = { status: 'open', blocks: [], activeRunId: 'run-1', queuedInputs: [] }
    const jobs = new Map([[jobKey(thread), job]])
    deps.jobs = { get: key => jobs.get(key) ?? null, set: (key, j) => void jobs.set(key, j) }
    await say('model gpt-b')
    expect(publisher.replies.map(r => r.text)).toEqual([expect.stringContaining('gpt-b')])
    expect(await saved()).toEqual({ model: 'gpt-b' })
    expect(await pending.listPending(queueKey(thread))).toEqual([])
    expect(await inputs.count()).toBe(0)
    expect(jobs.get(jobKey(thread))).toEqual(job)
  })

  it('needs no command allowlist', async () => {
    const { deps, publisher, say, saved } = setup()
    deps.commandAllowlist = ['U_OTHER']
    await say('effort high')
    expect(publisher.replies.map(r => r.text)).toEqual([expect.stringContaining('high')])
    expect(await saved()).toEqual({ effort: 'high' })
  })
})

describe.each(['C_FOO_TAG', 'C_CHAT_ONLY'])(
  'settings commands without a mention in %s',
  channelId => {
    it.each([
      ['model', {}],
      ['model gpt-b', { model: 'gpt-b' }],
      ['model gpt-gone', {}],
      ['effort high', { effort: 'high' }],
    ])('replies to %j and registers nothing', async (text, expected) => {
      const { deps, anthropic, inputs, publisher, say, saved } = setup()
      deps.config.channels.push({ channelId: 'C_CHAT_ONLY', allowlist: [], admins: [] })
      await say(text, { channelId, addressed: false })
      expect(publisher.replies).toHaveLength(1)
      expect(anthropic.prompts).toEqual([])
      expect(await inputs.count()).toBe(0)
      expect(await saved(channelId)).toEqual(expected)
    })

    it('stays silent for a user not on the channel allowlist', async () => {
      const { deps, publisher, say, saved } = setup()
      deps.config.channels.push({ channelId: 'C_CHAT_ONLY', allowlist: [], admins: [] })
      deps.allowlist = { isAllowed: () => false }
      await say('model gpt-b', { channelId, addressed: false })
      expect(publisher.replies).toEqual([])
      expect(await saved(channelId)).toEqual({})
    })
  },
)

describe('messages that are not settings commands', () => {
  it('refuses a user not on the channel allowlist, saving nothing', async () => {
    const { deps, anthropic, publisher, say, saved } = setup()
    deps.allowlist = { isAllowed: () => false }
    await say('model gpt-b')
    expect(publisher.replies.map(r => r.text)).toEqual([presentUnauthorized()])
    expect(anthropic.prompts).toEqual([])
    expect(await saved()).toEqual({})
  })

  it('registers the text when modelSettings is not wired', async () => {
    const { deps, inputs, say, saved } = setup()
    Reflect.deleteProperty(deps, 'modelSettings')
    await say('model gpt-b')
    expect(await inputs.count()).toBe(1)
    expect(await saved()).toEqual({})
  })

  it('triages and answers free text starting with the keyword', async () => {
    const { anthropic, publisher, say, saved } = setup()
    await say('model gpt-b please')
    expect(publisher.replies.map(r => r.text)).toEqual(['Answer'])
    expect(anthropic.prompts.map(isClassifyPrompt)).toEqual([true, false])
    expect(await saved()).toEqual({})
  })
})
