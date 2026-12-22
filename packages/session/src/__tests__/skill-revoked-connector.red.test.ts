import { testAdmission } from '../test-utils/test-admission.js'
import { describe, it, expect } from 'vitest'
import type { SkillSet } from '@learnn/execution'
import { handleSkillCommand } from '../skills/dispatch.js'
import { FakeSkillExecutor, RecordingPublisher } from '../test-utils/fake-skill-executor.js'
import { recordingLogger } from '../test-utils/recording-logger.js'
import { openTestDb, SqliteConnectorState, runConnectorMigrations } from '@learnn/storage-sqlite'

// r1-g3 / r0-4 (AC-4): a skill declaring an unavailable connector is blocked before executor.run.
const skill = (name: string, connectors: string[]) => ({
  name,
  path: `.agents/skills/${name}/SKILL.md`,
  frontmatter: { name, description: `the ${name} skill`, connectors, levels: [] as string[] },
})
const ctx = { channelId: 'C1', threadTs: 'T1', repo: 'learnn/learnn-tag' }

async function setup(skills: ReturnType<typeof skill>[]) {
  const db = openTestDb()
  runConnectorMigrations(db)
  const connectorState = new SqliteConnectorState(db)
  const executor = new FakeSkillExecutor()
  const publisher = new RecordingPublisher()
  const set: SkillSet = { runnable: skills, errors: [] }
  const deps = {
    skills: set,
    admission: await testAdmission(publisher, executor),
    publisher,
    inputs: { pendingCount: () => 0 },
    botName: 'tagbot',
    logger: recordingLogger().logger,
    connectorState,
  }
  return { deps, connectorState, executor, publisher }
}

describe('run <skill> on an unavailable connector (AC-4)', () => {
  it('r1-g3-w1: a revoked declared connector blocks the run and the reply names the reason', async () => {
    const { deps, connectorState, executor, publisher } = await setup([skill('refine', ['github'])])
    await connectorState.markUnavailable('github', 'revoked')

    expect(await handleSkillCommand(deps, ctx, 'run refine: story 13')).toBe(true)

    expect(executor.invocations).toHaveLength(0)
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('github')
    expect(publisher.replies[0]?.text.toLowerCase()).toContain('revoked')
  })

  it('r1-g3-w2: any one blocked connector among several blocks the run and is named', async () => {
    const { deps, connectorState, executor, publisher } = await setup([
      skill('refine', ['github', 'slack']),
    ])
    await connectorState.markUnavailable('slack', 'revoked')

    await handleSkillCommand(deps, ctx, 'run refine: x')

    expect(executor.invocations).toHaveLength(0)
    expect(publisher.replies[0]?.text).toContain('slack')
  })

  it('r1-g3-w3: a transiently unavailable declared connector also blocks the run', async () => {
    const { deps, connectorState, executor, publisher } = await setup([skill('refine', ['github'])])
    await connectorState.markUnavailable('github', 'transient-timeout')

    await handleSkillCommand(deps, ctx, 'run refine: x')

    expect(executor.invocations).toHaveLength(0)
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('github')
  })

  it('r1-g3-c1: an available declared connector still runs once', async () => {
    const { deps, executor } = await setup([skill('refine', ['github'])])

    await handleSkillCommand(deps, ctx, 'run refine: x')

    expect(executor.invocations).toHaveLength(1)
  })

  it('r1-g3-c2: a revoked connector the skill does not declare does not block it', async () => {
    const { deps, connectorState, executor } = await setup([skill('refine', ['github'])])
    await connectorState.markUnavailable('slack', 'revoked')

    await handleSkillCommand(deps, ctx, 'run refine: x')

    expect(executor.invocations).toHaveLength(1)
  })

  it('r1-g3-c3: a recovered connector runs again', async () => {
    const { deps, connectorState, executor } = await setup([skill('refine', ['github'])])
    await connectorState.markUnavailable('github', 'revoked')
    await connectorState.markAvailable('github')

    await handleSkillCommand(deps, ctx, 'run refine: x')

    expect(executor.invocations).toHaveLength(1)
  })
})
