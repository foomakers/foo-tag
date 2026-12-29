import { expect, it, vi } from 'vitest'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import {
  makeTestConfig,
  boundChannel,
  makeChannelMessage,
  withChannels,
} from '@learnn/shared/test-utils'
import { dirname } from 'node:path'
import {
  openTestDb,
  SqliteInputStore,
  SqliteConnectorState,
  sqlitePorts,
} from '@learnn/storage-sqlite'
import { handleMention, handleSkillCommand, type SkillJob } from '@learnn/session'
import {
  FakeSkillExecutor,
  isClassifyPrompt,
  recordingLogger,
  RecordingPublisher,
} from '@learnn/session/test-utils'
import { startCommands } from '../skills.js'

const config = makeTestConfig({ commandAllowlist: ['U_HUMAN'] })
const grants = { connectors: ['github'], levels: ['read'] }
const skill = {
  name: 'refine',
  path: '.agents/skills/refine/SKILL.md',
  frontmatter: { ...grants, name: 'refine', description: 'refine' },
}
const skills = { runnable: [skill], errors: [] }
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

function setup() {
  const db = openTestDb()
  return {
    db,
    ports: sqlitePorts(db),
    dataDir: dirname(db.name),
    ...withChannels(config),
    logger: recordingLogger().logger,
    publisher: new RecordingPublisher(),
    connectorState: new SqliteConnectorState(db),
  }
}

it.each([false, true])(
  'r2-5 serializes coordinator runs at the skill cap (failure %s)',
  async fail => {
    const deps = setup()
    const release = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<void>()
    const prompts: string[] = []
    const pipeline = {
      ...deps,
      ...(await startCommands(deps, {
        skills,
        executor: {
          async run() {
            await release.promise
            return { status: 'completed', output: 'done' }
          },
        },
      })),
      inputs: new SqliteInputStore(deps.db),
      allowlist: { isAllowed: () => true },
      backlog: new FakeGitHubBacklogApi({ issues: [] }),
      anthropic: {
        async complete(prompt: string) {
          prompts.push(prompt)
          if (isClassifyPrompt(prompt)) return '{"verdict":"answerable","confidence":"high"}'
          await answer.promise
          if (fail) throw new Error('answer failed')
          return 'reply'
        },
      },
    }
    const mention = (eventId: string, text: string) =>
      handleMention(pipeline, makeChannelMessage({ eventId, ts: eventId, text: `${text}` }))
    const running = ['A', 'B', 'C', 'D'].map(id => mention(id, 'run refine: work'))
    await tick()
    const mentions = [mention('1', 'What is this?'), mention('2', 'How does it work?')]
    try {
      await tick()
      expect(prompts.filter(isClassifyPrompt)).toHaveLength(1)
      expect(prompts).toHaveLength(2)
      expect(pipeline.tracker.counts()).toEqual({ skill: 4, coordinator: 1 })
      answer.resolve()
      await Promise.all(mentions)
      expect(prompts.map(isClassifyPrompt)).toEqual([true, false, true, false])
      expect(pipeline.tracker.counts()).toEqual({ skill: 4, coordinator: 0 })
    } finally {
      answer.resolve()
      release.resolve()
      await Promise.all([...running, ...mentions])
      deps.db.close()
    }
  },
)

it('r3-2 aborts timed-out triage and waits for settlement before the next mention', async () => {
  const deps = setup()
  const first = Promise.withResolvers<string>()
  const signals: Array<AbortSignal | undefined> = []
  const pipeline = {
    ...deps,
    ...(await startCommands(deps, { skills, executor: new FakeSkillExecutor() })),
    inputs: new SqliteInputStore(deps.db),
    allowlist: { isAllowed: () => true },
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    anthropic: {
      async complete(_prompt: string, signal?: AbortSignal) {
        signals.push(signal)
        if (signals.length === 1) return first.promise
        return '{"verdict":"needs-sandbox","deferred":"second"}'
      },
    },
  }
  const release = Array.from({ length: 4 }, () => pipeline.tracker.begin('skill'))
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  const mentions = ['1', '2'].map(eventId =>
    handleMention(pipeline, makeChannelMessage({ eventId, ts: eventId, text: 'What is this?' })),
  )
  try {
    await tick()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(signals).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(true)
    expect(pipeline.tracker.counts()).toEqual({ skill: 4, coordinator: 1 })
    first.resolve('{"verdict":"answerable","confidence":"high"}')
    await Promise.all(mentions)
    expect(signals).toHaveLength(2)
    expect(deps.publisher.replies.map(r => r.text)).toEqual([
      expect.stringContaining("couldn't"),
      expect.stringContaining('second'),
    ])
    expect(pipeline.tracker.counts().coordinator).toBe(0)
  } finally {
    first.resolve('')
    await Promise.all(mentions)
    vi.useRealTimers()
    release.forEach(finish => finish())
    deps.db.close()
  }
})

it.each([
  ['different channel', { channelId: 'old-channel' }],
  ['different repository', { repo: 'old/repo' }],
  ['removed skill', { skill: 'removed' }],
  ['changed levels', { grants: { ...grants, levels: ['write'] } }],
  ['changed connectors', { grants: { ...grants, connectors: [] } }],
] as const)(
  'r2-3 refuses a restored job with %s and runs the next eligible job',
  async (_, change) => {
    const deps = setup()
    const executor = new FakeSkillExecutor()
    const job: SkillJob = {
      ...boundChannel(config),
      threadTs: 'old',
      skill: skill.name,
      input: 'old',
      grants,
    }
    const insert = deps.db.prepare('INSERT INTO queued_jobs (job_ref, payload) VALUES (?, ?)')
    insert.run('old', JSON.stringify({ ...job, ...change }))
    insert.run('ok', JSON.stringify({ ...job, threadTs: 'ok', input: 'ok' }))
    try {
      await startCommands(deps, { skills, executor })
      await tick()
      expect(executor.invocations.map(i => i.input)).toEqual(['ok'])
      expect(deps.publisher.replies.filter(r => r.threadTs === 'old')).toMatchObject([
        { text: expect.stringMatching(/unavailable|isn't available|blocked/) },
      ])
    } finally {
      deps.db.close()
    }
  },
)

it('r2-3 blocks both queued and fresh jobs after connector revocation', async () => {
  const deps = setup()
  const release = Promise.withResolvers<void>()
  const executor = new FakeSkillExecutor()
  const { commands } = await startCommands(deps, {
    skills,
    executor: {
      async run(invocation) {
        await release.promise
        return executor.run(invocation)
      },
    },
  })
  const submit = (threadTs: string) =>
    handleSkillCommand(
      { ...deps, ...commands!, botName: config.channel.botName, inputs: { pendingCount: () => 0 } },
      { ...boundChannel(config), threadTs },
      `run refine: ${threadTs}`,
    )
  const running = ['A', 'B', 'C', 'D'].map(submit)
  try {
    await submit('E')
    expect(deps.publisher.replies[0]?.text).toContain('Queued, position 1')
    await deps.connectorState.markUnavailable('github', 'revoked')
    await submit('F')
    release.resolve()
    await Promise.all(running)
    await tick()
    expect(executor.invocations.map(i => i.input)).toEqual(['A', 'B', 'C', 'D'])
    for (const id of ['E', 'F']) {
      const replies = deps.publisher.replies.filter(r => r.threadTs === id)
      expect(replies.at(-1)?.text).toContain('revoked')
      expect(replies.some(r => r.text.includes('started'))).toBe(false)
    }
  } finally {
    release.resolve()
    await tick()
    deps.db.close()
  }
})
