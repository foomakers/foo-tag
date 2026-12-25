import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { presentBudgetBlock, presentError } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import type { ProviderId, ProviderSettings } from '@learnn/shared'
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
import type { Budget } from '../budget/index.js'
import { BudgetRefusal, RealAnthropicClient } from '../coordinator.js'
import { ThreadRuns } from '../next-run-input.js'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { OpenAiCompatibleClient } from '../providers/openai-compatible.js'
import {
  echoingFailureNames,
  echoingFailures,
  fakeModelTransport,
  leakedKeys,
  recordingLogger,
  scriptCoordinator,
  sentinelKeys,
  sentinelProviders,
  sentKey,
  type TransportScript,
} from '../test-utils/index.js'

const run = { runId: 'run-1', jobId: 'job-1' }
const question = 'What is photosynthesis?'
const block = { id: 1, type: 'budget', binding: 'job', reason: 'job limit reached' } as const
const settings: ProviderSettings = {
  models: sentinelProviders.map(id => ({ id: `${id}-m`, provider: id, inputLimit: 1000 })),
  defaultModel: 'anthropic-m',
}
/** Valid for the Messages and the Responses API at once. */
const answered: TransportScript = {
  json: {
    content: [{ type: 'text', text: 'The answer.' }],
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'The answer.' }] }],
    usage: { input_tokens: 10, output_tokens: 2 },
  },
}

/** The real client over a scripted provider; the free token count always succeeds. */
function realClient(id: ProviderId, script: TransportScript, allowed = true) {
  const { fetch, calls } = fakeModelTransport(script)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) =>
    url.endsWith('/count_tokens') ? Response.json({ input_tokens: 10 }) : fetch(url, init),
  )
  const budget: Budget = {
    requiresInputBound: async () => false,
    check: async () => (allowed ? { allowed, worstCase: 1 } : { allowed, block }),
    record: async () => 1,
  }
  const apiKey = sentinelKeys[id]
  const client =
    id === 'anthropic'
      ? new RealAnthropicClient(apiKey, 'm', budget, run)
      : new OpenAiCompatibleClient({ id, apiKey }, { id: 'm', inputLimit: 1000 }, budget, run)
  return { client, calls }
}

/** The mention pipeline answering on `client`; `sinks` is all it replied and logged. */
function pipeline(client: RealAnthropicClient | OpenAiCompatibleClient) {
  const db = openTestDb()
  onTestFinished(() => {
    db.close()
  })
  const publisher = new FakeConversationPublisher()
  const { logger, ...logs } = recordingLogger()
  const { threadSettings: threads } = collaborationStore(db)
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig()),
    allowlist: { isAllowed: async () => true },
    inputs: new SqliteInputStore(db),
    runs: new ThreadRuns(new SqlitePendingInputs(db)),
    anthropic: scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' } }),
    answerModel: async () => ({ ok: true, client }),
    modelSettings: {
      access: async () => ({ settings, isOn: () => true }),
      threads,
      channels: sqlitePorts(db).config,
    },
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger,
  }
  const say = (text: string) => handleMention(deps, makeChannelMessage({ text }))
  return { say, texts: () => publisher.replies.map(r => r.text), logs, sinks: [publisher, logs] }
}

const thrownBy = (work: Promise<unknown>) =>
  work.then(
    () => expect.unreachable('expected a failure'),
    (error: unknown) => error,
  )

afterEach(() => {
  vi.unstubAllGlobals()
})

describe.each(sentinelProviders)('%s key', id => {
  it('is sent to the provider but not shown with an answer', async () => {
    const { client, calls } = realClient(id, answered)
    const { say, texts, logs, sinks } = pipeline(client)
    await say(question)
    expect(calls.map(c => sentKey(c.init))).toEqual([sentinelKeys[id]])
    expect(texts()).toEqual(['The answer.'])
    expect(logs.records).not.toEqual([])
    expect(leakedKeys(...sinks)).toEqual([])
  })

  it.each(echoingFailureNames)('is not in the error thrown on: %s', async name => {
    const { client, calls } = realClient(id, echoingFailures[name](sentinelKeys[id]))
    const error = await thrownBy(client.complete(question))
    expect(calls.map(c => sentKey(c.init))).toEqual([sentinelKeys[id]])
    expect(error).toBeInstanceOf(Error)
    expect(leakedKeys(error)).toEqual([])
  })

  it.each(echoingFailureNames)('is not in the reply or logs on: %s', async name => {
    const { client, calls } = realClient(id, echoingFailures[name](sentinelKeys[id]))
    const { say, texts, sinks } = pipeline(client)
    await say(question)
    expect(calls).toHaveLength(1)
    expect(texts()).toEqual([presentError(makeTestConfig().channel.botName)])
    expect(leakedKeys(...sinks)).toEqual([])
  })

  it('is not shown by a budget refusal', async () => {
    const { client, calls } = realClient(id, answered, false)
    const error = await thrownBy(client.complete(question))
    expect(error).toBeInstanceOf(BudgetRefusal)
    const { say, texts, sinks } = pipeline(client)
    await say(question)
    expect(texts()).toEqual([presentBudgetBlock(block)])
    expect(calls).toEqual([])
    expect(leakedKeys(error, ...sinks)).toEqual([])
  })

  it.each(['model', 'effort'])('is not echoed when given as the %s', async field => {
    const { client, calls } = realClient(id, answered)
    const { say, texts, sinks } = pipeline(client)
    await say(`${field} ${sentinelKeys[id]}`)
    expect(texts()).toEqual([expect.stringContaining('Not saved')])
    expect(calls).toEqual([])
    expect(leakedKeys(...sinks)).toEqual([])
  })
})
