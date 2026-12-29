import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  presentBudgetBlock,
  presentClarification,
  presentError,
  presentInputQueued,
  presentMixed,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { MemoryProposals } from '@learnn/execution'
import { createLogger, untrusted, type ChannelMessage } from '@learnn/shared'
import {
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
  withChannels,
} from '@learnn/shared/test-utils'
import { openTestDb, SqliteInputStore, SqlitePendingInputs } from '@learnn/storage-sqlite'
import { BudgetRefusal } from '../coordinator.js'
import { ThreadRuns } from '../next-run-input.js'
import { handleMention, handlePassiveReply, type MentionPipelineDeps } from '../pipeline.js'
import { FakeAnthropicClient, isClassifyPrompt, scriptCoordinator } from '../test-utils/index.js'

const threadTs = '1700000000.000100'
const prompt = 'What is photosynthesis?'
const answerable = { verdict: 'answerable', confidence: 'high' }
const mixed = { verdict: 'mixed', confidence: 'high', deferred: 'run the tests' }
const needsSandbox = { verdict: 'needs-sandbox', confidence: 'high' }
const refusal = {
  ok: false as const,
  requested: 'gpt-gone',
  origin: 'thread' as const,
  allowed: ['claude-a', 'gpt-b'],
}
const decision = JSON.stringify({ decision: 'reply', text: 'Passive answer' })

function setup({
  verdict = answerable,
  answer = new FakeAnthropicClient({ reply: 'Chosen' }),
} = {}) {
  const db = openTestDb()
  onTestFinished(() => {
    db.close()
  })
  const publisher = new FakeConversationPublisher()
  const logger = createLogger('silent')
  const triage = scriptCoordinator({ verdict, answer: 'Default' })
  const answerModel = vi.fn<NonNullable<MentionPipelineDeps['answerModel']>>(async () => ({
    ok: true,
    client: answer,
  }))
  const sandbox = vi.fn(() => {
    throw new Error('Unexpected sandbox')
  })
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig()),
    allowlist: { isAllowed: () => true, isAdmin: () => false },
    inputs: new SqliteInputStore(db),
    runs: new ThreadRuns(new SqlitePendingInputs(db)),
    anthropic: triage,
    answerModel,
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger,
    sandbox: {
      provider: sandbox,
      progress: { open: async () => 'progress', update: async () => {} },
      logger,
    },
  }
  const say = (text: string, overrides: Partial<ChannelMessage> = {}) =>
    handleMention(deps, makeChannelMessage({ text, ...overrides }))
  const texts = () => publisher.replies.map(r => r.text)
  return { deps, triage, answer, answerModel, sandbox, say, texts }
}

describe('answer model', () => {
  it('answers on the answer client and triages on the default one', async () => {
    const { triage, answer, answerModel, say, texts } = setup()
    await say(prompt)
    expect(texts()).toEqual(['Chosen'])
    expect(triage.prompts.map(isClassifyPrompt)).toEqual([true])
    expect(answer.prompts).toEqual([prompt])
    expect(answerModel).toHaveBeenCalledTimes(1)
  })

  it('answers the answerable part of a mixed request on the answer client', async () => {
    const { triage, answer, answerModel, say, texts } = setup({ verdict: mixed })
    await say(prompt)
    expect(texts()).toEqual([presentMixed('Chosen', 'run the tests')])
    expect(triage.prompts.map(isClassifyPrompt)).toEqual([true])
    expect(answer.prompts).toEqual([prompt])
    expect(answerModel).toHaveBeenCalledTimes(1)
  })

  it('answers on the default client without answerModel', async () => {
    const { deps, triage, say, texts } = setup()
    delete deps.answerModel
    await say(prompt)
    expect(texts()).toEqual(['Default'])
    expect(triage.prompts.map(isClassifyPrompt)).toEqual([true, false])
  })

  it('answers a queued mention on the client of its own scope', async () => {
    const answering = Promise.withResolvers<void>()
    const release = Promise.withResolvers<string>()
    const first = new FakeAnthropicClient(() => {
      answering.resolve()
      return release.promise
    })
    const { deps, triage, answerModel, say, texts } = setup()
    deps.scope = ({ eventId }) => ({
      anthropic: triage,
      answerModel: eventId === 'Ev1' ? async () => ({ ok: true, client: first }) : answerModel,
    })
    const running = say(prompt)
    await Promise.race([answering.promise, running])
    await say('And then?', { eventId: 'Ev2', ts: '1700000000.000200', threadTs })
    release.resolve('First')
    await running
    expect(texts()).toEqual([presentInputQueued(), 'First', 'Chosen'])
  })

  it.each([
    { verdict: answerable, channelId: 'C_FOO_TAG' },
    { verdict: needsSandbox, channelId: 'C_FOO_TAG' },
    { verdict: answerable, channelId: 'C_CHAT_ONLY' },
  ])('a refused model gets one reply only: $verdict.verdict in $channelId', async c => {
    const { deps, triage, answer, answerModel, sandbox, say, texts } = setup(c)
    deps.config.channels.push({ channelId: 'C_CHAT_ONLY', allowlist: [], admins: [] })
    answerModel.mockResolvedValue(refusal)
    await say(prompt, { channelId: c.channelId })
    expect(texts()).toHaveLength(1)
    for (const id of [refusal.requested, ...refusal.allowed]) expect(texts()[0]).toContain(id)
    expect([...triage.prompts, ...answer.prompts]).toEqual([])
    expect(sandbox).not.toHaveBeenCalled()
    expect(answerModel).toHaveBeenCalledTimes(1)
  })

  it.each(['status', 'skills', ''])('does not resolve the model for "%s"', async text => {
    const { deps, triage, answer, answerModel, say, texts } = setup()
    answerModel.mockResolvedValue(refusal)
    await say(text)
    expect(texts()).toHaveLength(1)
    if (!text) expect(texts()).toEqual([presentClarification(deps.config.channel.botName)])
    expect(texts()[0]).not.toContain(refusal.requested)
    expect(answerModel).not.toHaveBeenCalled()
    expect([...triage.prompts, ...answer.prompts]).toEqual([])
  })

  it('reports a budget refusal of the answer client', async () => {
    const block = { id: 1, type: 'budget' as const, binding: 'job' as const, reason: 'job limit' }
    const answer = new FakeAnthropicClient(() => {
      throw new BudgetRefusal(block)
    })
    const { say, texts } = setup({ answer })
    await say(prompt)
    expect(texts()).toEqual([presentBudgetBlock(block)])
  })

  it('reports an error of the answer client, without falling back', async () => {
    const { deps, triage, say, texts } = setup({ answer: new FakeAnthropicClient({ fail: true }) })
    await say(prompt)
    expect(texts()).toEqual([presentError(deps.config.channel.botName)])
    expect(triage.prompts).toHaveLength(1)
  })

  it('completes on a client without memoryReply where memory is wired', async () => {
    const { deps, triage, answer, say, texts } = setup()
    const memoryReply = vi.fn(async () => ({ text: 'Default memory', receipts: [] }))
    deps.memory = new MemoryProposals(new FakeConversationPublisher(), () => null)
    deps.anthropic = { complete: triage.complete.bind(triage), memoryReply }
    await say(prompt)
    expect(texts()).toEqual(['Chosen'])
    expect(answer.prompts).toEqual([prompt])
    expect(memoryReply).not.toHaveBeenCalled()
  })
})

describe('passive reply model', () => {
  const event = makeChannelMessage({
    text: 'The threshold was 30.',
    threadTs: '1700000000.000000',
    addressed: false,
  })

  it('decides on the answer client', async () => {
    const { deps, triage, texts } = setup({ answer: new FakeAnthropicClient({ reply: decision }) })
    await handlePassiveReply(deps, event)
    expect(texts()).toEqual([untrusted('Passive answer')])
    expect(triage.prompts).toEqual([])
  })

  it('decides on the default client without answerModel', async () => {
    const { deps, texts } = setup()
    delete deps.answerModel
    deps.anthropic = new FakeAnthropicClient({ reply: decision })
    await handlePassiveReply(deps, event)
    expect(texts()).toEqual([untrusted('Passive answer')])
  })

  it('stays silent when the model is refused', async () => {
    const { deps, answerModel, texts } = setup()
    const anthropic = new FakeAnthropicClient({ reply: decision })
    deps.anthropic = anthropic
    answerModel.mockResolvedValue(refusal)
    await handlePassiveReply(deps, event)
    expect(texts()).toEqual([])
    expect(anthropic.prompts).toEqual([])
  })
})
