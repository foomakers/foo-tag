import { expect, it } from 'vitest'
import { ConnectorStateStore } from '@learnn/connectors'
import { makeTestConfig, openTestDb } from '@learnn/shared/test-utils'
import { handleSkillCommand, type SkillJob } from '@learnn/session'
import { FakeSkillExecutor, recordingLogger, RecordingPublisher } from '@learnn/session/test-utils'
import { startCommands } from '../skills.js'

const config = makeTestConfig()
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
    config,
    logger: recordingLogger().logger,
    publisher: new RecordingPublisher(),
    connectorState: new ConnectorStateStore(db),
  }
}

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
      ...config.channel,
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
      { ...deps, ...commands!, botName: config.slack.botName, inputs: { pendingCount: () => 0 } },
      { ...config.channel, threadTs },
      `run refine: ${threadTs}`,
    )
  const running = ['A', 'B', 'C', 'D'].map(submit)
  try {
    await submit('E')
    expect(deps.publisher.replies[0]?.text).toContain('Queued, position 1')
    deps.connectorState.markUnavailable('github', 'revoked')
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
