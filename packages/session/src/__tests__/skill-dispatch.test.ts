import { testAdmission } from '../test-utils/test-admission.js'
import { plainText } from '@learnn/shared'
import { describe, it, expect } from 'vitest'
import type { SkillSet } from '@learnn/execution'
import { handleSkillCommand, SandboxSkillExecutor } from '../skills/dispatch.js'
import { FakeSkillExecutor, RecordingPublisher } from '../test-utils/fake-skill-executor.js'
import { recordingLogger } from '../test-utils/recording-logger.js'
import {
  InMemoryFakeSandboxProvider,
  InMemoryRunCapabilityStore,
} from '@learnn/execution/test-utils'

const skill = (name: string, connectors: string[] = [], levels: string[] = []) => ({
  name,
  path: `.agents/skills/${name}/SKILL.md`,
  frontmatter: { name, description: `the ${name} skill`, connectors, levels },
})

const set = (runnable: ReturnType<typeof skill>[]): SkillSet => ({ runnable, errors: [] })
const ctx = { channelId: 'C1', threadTs: 'T1', repo: 'learnn/foo-tag' }

async function deps(skills: SkillSet, executor = new FakeSkillExecutor(), pending = 0) {
  const publisher = new RecordingPublisher()
  return {
    deps: {
      skills,
      admission: await testAdmission(publisher, executor),
      publisher,
      inputs: { pendingCount: () => pending },
      botName: 'tagbot',
      logger: recordingLogger().logger,
    },
    publisher,
    executor,
  }
}

describe('handleSkillCommand (AC-1 run / AC-3 unknown / edge)', () => {
  it('returns false for a non-command, leaving triage to the caller', async () => {
    const { deps: d } = await deps(set([skill('refine')]))
    expect(await handleSkillCommand(d, ctx, 'what is the status of the release?')).toBe(false)
  })

  it('dispatches a resolved run with its input and declared grants, no triage (AC-1)', async () => {
    const {
      deps: d,
      executor,
      publisher,
    } = await deps(set([skill('refine', ['github'], ['write'])]))

    const handled = await handleSkillCommand(d, ctx, 'run refine: story 13')

    expect(handled).toBe(true)
    expect(executor.invocations).toEqual([
      {
        channelId: 'C1',
        repo: 'learnn/foo-tag',
        skill: 'refine',
        manifestPath: '.agents/skills/refine/SKILL.md',
        input: 'story 13',
        grants: { connectors: ['github'], levels: ['write'] },
      },
    ])
    expect(publisher.replies[0]).toMatchObject({ channelId: 'C1', threadTs: 'T1' })
    expect(publisher.replies[0].text).toContain('story 13')
  })

  it('runs with no initial input when the input is empty (empty-input edge)', async () => {
    const { deps: d, executor } = await deps(set([skill('refine')]))

    await handleSkillCommand(d, ctx, 'run refine:')

    expect(executor.invocations[0].input).toBe('')
  })

  it('tells the user an unknown skill is unavailable and runs nothing (AC-3)', async () => {
    const { deps: d, executor, publisher } = await deps(set([skill('refine')]))

    const handled = await handleSkillCommand(d, ctx, 'run ghost: anything')

    expect(handled).toBe(true)
    expect(executor.invocations).toEqual([])
    expect(publisher.replies[0].text).toContain('ghost')
    expect(publisher.replies[0].text.toLowerCase()).toContain("isn't available")
  })

  it('lists the runnable skills on `skills`', async () => {
    const { deps: d, publisher } = await deps(set([skill('refine'), skill('deploy')]))

    await handleSkillCommand(d, ctx, 'skills')

    expect(publisher.replies[0].text).toContain('refine')
    expect(publisher.replies[0].text).toContain('deploy')
  })

  it('reports no runnable skills when the set is empty (system-error edge)', async () => {
    const { deps: d, publisher } = await deps(set([]))

    await handleSkillCommand(d, ctx, 'skills')

    expect(publisher.replies[0].text.toLowerCase()).toContain('no runnable skills')
  })
})

describe('handleSkillCommand status / skills connectors (AC-1..4)', () => {
  it('replies to status with repo, pending count and untracked cost, running nothing', async () => {
    const { deps: d, publisher, executor } = await deps(set([skill('refine')]), undefined, 3)

    expect(await handleSkillCommand(d, ctx, '  STATUS  ')).toBe(true)

    const text = publisher.replies[0].text
    expect(text).toContain('learnn/foo-tag')
    expect(text).toContain('Pending inputs: 3')
    expect(text).toContain('Cost: not tracked yet (0)')
    expect(executor.invocations).toEqual([])
  })

  it('reports zero pending on status with no inputs', async () => {
    const { deps: d, publisher } = await deps(set([]))
    await handleSkillCommand(d, ctx, 'status')
    expect(publisher.replies[0].text).toContain('Pending inputs: 0')
  })

  it('does not handle free-text status/skills (AC-4)', async () => {
    const { deps: d, publisher } = await deps(set([skill('refine')]))
    expect(await handleSkillCommand(d, ctx, 'status please')).toBe(false)
    expect(await handleSkillCommand(d, ctx, 'what skills are there?')).toBe(false)
    expect(publisher.replies).toEqual([])
  })

  it('lists declared connectors, and none for a skill without them (AC-3)', async () => {
    const { deps: d, publisher } = await deps(set([skill('refine', ['github']), skill('deploy')]))
    await handleSkillCommand(d, ctx, 'skills')
    expect(plainText(publisher.replies[0].text)).toContain('`refine` — connectors: github')
    expect(publisher.replies[0].text).not.toContain('`deploy` —')
  })
})

describe('SandboxSkillExecutor (drives a provider run, no model)', () => {
  it.each(['pi', 'claude-code'] as const)(
    'applies only permitted Connector grants during a %s skill',
    async agent => {
      const provider = new InMemoryFakeSandboxProvider()
      const execution = new InMemoryRunCapabilityStore()
      const run = new SandboxSkillExecutor(provider).run(
        {
          ...ctx,
          skill: 'refine',
          input: 'story 13',
          grants: { connectors: ['github'], levels: ['write'] },
          start: {
            ok: true,
            provider: 'docker-pi',
            snapshot: {
              environmentId: 'e1',
              agent,
              model: 'claude-sonnet-4-6',
              provider: 'anthropic',
              setupScript: '',
              variables: [],
            },
          },
        },
        { ...ctx, execution },
      )
      await new Promise(resolve => setImmediate(resolve))
      const grants = execution.grantsFor('run-fake-job-1')
      await provider.complete('fake-job-1')
      expect(await run).toMatchObject({ status: 'completed', output: 'echo: story 13' })
      expect(grants).toEqual(agent === 'pi' ? ['github:write'] : [])
    },
  )

  it('starts a job, feeds the input and returns the terminal result', async () => {
    const provider = new InMemoryFakeSandboxProvider()
    const executor = new SandboxSkillExecutor(provider)

    const run = executor.run({
      channelId: 'C1',
      repo: 'learnn/foo-tag',
      skill: 'refine',
      input: 'story 13',
      grants: { connectors: [], levels: [] },
    })
    // Let startJob + sendInput settle, then drive the job to completion.
    await new Promise(resolve => setImmediate(resolve))
    await provider.complete('fake-job-1')
    const result = await run

    expect(provider.startedChannels).toEqual(['C1'])
    expect(result.status).toBe('completed')
    expect(result.output).toContain('echo: story 13')
  })
})

it('settles the allocated job if sending skill input fails', async () => {
  class UnavailableInput extends InMemoryFakeSandboxProvider {
    override async sendInput() {
      throw new Error('private input failure')
    }
  }
  const provider = new UnavailableInput()
  const executor = new SandboxSkillExecutor(provider)
  const result = await executor.run({
    channelId: 'C1',
    repo: 'o/r',
    skill: 'refine',
    input: '#7',
    grants: { connectors: [], levels: [] },
  })
  expect(result).toMatchObject({ status: 'failed', output: '' })
  expect(await provider.result('fake-job-1')).toMatchObject({ status: 'stopped' })
})

describe('writes a skill left uncertain', () => {
  const uncertain = [{ id: 7, type: 'crm.create', keyed: false }]
  class UncertainWrites extends InMemoryFakeSandboxProvider {
    override async result(jobId: string) {
      return { ...(await super.result(jobId)), uncertain }
    }
  }

  it.each(['completes', 'is stopped', 'cannot take its input'])(
    'are stated in the thread when the run %s',
    async end => {
      const provider = new UncertainWrites()
      if (end === 'cannot take its input')
        provider.sendInput = () => Promise.reject(new Error('refused'))
      const executor = new SandboxSkillExecutor(provider)
      const publisher = new RecordingPublisher()
      const { deps: d } = await deps(set([skill('refine')]))
      const admission = await testAdmission(publisher, executor)
      const run = handleSkillCommand({ ...d, publisher, admission }, ctx, 'run refine: go')
      await new Promise(resolve => setImmediate(resolve))
      if (end === 'completes') await provider.complete('fake-job-1')
      if (end === 'is stopped') await provider.stop('fake-job-1')
      await run
      expect(plainText(publisher.replies.at(-1)?.text ?? '')).toContain('#7 `crm.create`')
    },
  )
})
