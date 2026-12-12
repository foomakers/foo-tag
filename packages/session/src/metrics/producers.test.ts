import { expect, it } from 'vitest'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import { makeMentionEvent, FakeSlackPublisher } from '@learnn/slack/test-utils'
import { openTestDb, makeTestConfig } from '@learnn/shared/test-utils'
import { handleMention } from '../pipeline.js'
import { openSandboxConversation } from '../sandbox-conversation.js'
import { SandboxSkillExecutor } from '../skills/dispatch.js'
import { recordingLogger, scriptCoordinator } from '../test-utils/index.js'
import { SessionTimings, readTimings } from './latency.js'
import { PilotActivity, readPilotActivity } from './activity.js'

it('counts posted answers, excluding deferrals, failures, retries and notes', async () => {
  const db = openTestDb()
  const activity = new PilotActivity(db)
  const timings = new SessionTimings(db, () => 2000)
  const publisher = Object.assign(new FakeSlackPublisher(), { acknowledgeMention: async () => {} })
  const deps = {
    config: makeTestConfig(),
    inputs: new SqliteInputStore(db),
    activity,
    timings,
    backlog: new FakeGitHubBacklogApi(),
    logger: recordingLogger().logger,
    publisher,
  }
  async function send(id: string, text: string, verdict: string, failAnswer = false) {
    await handleMention(
      {
        ...deps,
        anthropic: scriptCoordinator({
          verdict: { verdict, confidence: 'high', deferred: 'code' },
          failAnswer,
        }),
      },
      makeMentionEvent({ text: '<@U_BOT> ' + text, eventId: id, ts: '1.000' }),
    )
  }
  await send('1', 'hello', 'answerable')
  await send('1', 'hello', 'answerable')
  await send('2', 'code please', 'needs-sandbox')
  await send('3', 'hello', 'answerable', true)
  await send('4', '// aside', 'answerable')
  await send('5', 'status', 'bypass')
  await send('6', 'list open issues', 'answerable')
  expect(readPilotActivity(db)).toMatchObject({ mentions: 5, answers: 3 })
  expect(readTimings(db)).toEqual(Array(5).fill({ kind: 'reaction', ms: 1000 }))
  db.close()
})

it('observes sandbox readiness, visible progress and terminal job outcomes', async () => {
  const db = openTestDb()
  let now = 100
  const timings = new SessionTimings(db, () => now)
  const activity = new PilotActivity(db)
  const provider = new InMemoryFakeSandboxProvider()
  const progress = {
    open: async () => {
      now = 150
      return 'message'
    },
    update: async () => {
      now = 200
    },
  }
  const result = await openSandboxConversation(
    { timings, activity, provider, progress, logger: recordingLogger().logger },
    { channelId: 'ch', repo: 'repo', prompt: 'start' },
    { channelId: 'ch', threadTs: 'thread' },
  )
  if (!result.ok) throw Error('conversation did not open')
  await result.conversation.send('first')
  await result.conversation.send('second')
  await provider.complete(result.conversation.jobId)
  await result.conversation.done
  const executor = new SandboxSkillExecutor(provider)
  const invocation = {
    channelId: 'ch',
    repo: 'repo',
    skill: 'refine',
    input: '',
    grants: { connectors: [], levels: [] },
  }
  const job = executor.run(invocation, { timings, activity })
  await provider.stop('fake-job-2')
  await job
  expect(readPilotActivity(db)).toMatchObject({ jobs: 1, skills: 1 })
  expect(readTimings(db)).toEqual([
    { kind: 'ready', ms: 0 },
    { kind: 'progress', ms: 50 },
    { kind: 'ready', ms: 0 },
  ])
  db.close()
})

it.each([
  [
    'additional columns',
    'ALTER TABLE pilot_mentions ADD COLUMN extra TEXT; ALTER TABLE pilot_answers ADD COLUMN extra TEXT',
    1,
    1,
  ],
  [
    'mention insert error',
    "CREATE TRIGGER reject BEFORE INSERT ON pilot_mentions BEGIN SELECT RAISE(ABORT, 'unavailable'); END",
    0,
    0,
  ],
  [
    'answer insert error',
    "CREATE TRIGGER reject BEFORE INSERT ON pilot_answers BEGIN SELECT RAISE(ABORT, 'unavailable'); END",
    1,
    0,
  ],
] as const)('finishes the input and replies once despite %s', async (_, ddl, mentions, answers) => {
  const db = openTestDb()
  const activity = new PilotActivity(db)
  const inputs = new SqliteInputStore(db)
  const publisher = new FakeSlackPublisher()
  const deps = {
    config: makeTestConfig(),
    inputs,
    activity,
    publisher,
    backlog: new FakeGitHubBacklogApi(),
    logger: recordingLogger().logger,
    anthropic: scriptCoordinator({
      verdict: { verdict: 'answerable', confidence: 'high' },
      answer: 'yes',
    }),
  }
  db.exec(ddl)
  const event = makeMentionEvent({ text: '<@U_BOT> hello' })
  await handleMention(deps, event)
  await handleMention(deps, event)
  expect(publisher.replies.map(r => r.text)).toEqual(['yes'])
  expect(db.prepare('SELECT state FROM inputs').pluck().all()).toEqual(['completed'])
  expect(readPilotActivity(db)).toMatchObject({ mentions, answers })
  db.close()
})
