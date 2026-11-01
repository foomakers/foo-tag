import { describe, it, expect } from 'vitest'
import type { SkillSet } from '@learnn/execution'
import { handleSkillCommand, SandboxSkillExecutor } from '../skills/dispatch.js'
import { FakeSkillExecutor, RecordingPublisher } from '../test-utils/fake-skill-executor.js'
import { recordingLogger } from '../test-utils/recording-logger.js'
import { InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'

const skill = (name: string, connectors: string[] = [], levels: string[] = []) => ({
  name,
  path: `.agents/skills/${name}/SKILL.md`,
  frontmatter: { name, description: `the ${name} skill`, connectors, levels },
})

const set = (runnable: ReturnType<typeof skill>[]): SkillSet => ({ runnable, errors: [] })
const ctx = { channelId: 'C1', threadTs: 'T1', repo: 'learnn/learnn-tag' }

function deps(skills: SkillSet, executor = new FakeSkillExecutor()) {
  const publisher = new RecordingPublisher()
  return {
    deps: { skills, executor, publisher, botName: 'tagbot', logger: recordingLogger().logger },
    publisher,
    executor,
  }
}

describe('handleSkillCommand (AC-1 run / AC-3 unknown / edge)', () => {
  it('returns false for a non-command, leaving triage to the caller', async () => {
    const { deps: d } = deps(set([skill('refine')]))
    expect(await handleSkillCommand(d, ctx, 'what is the status of the release?')).toBe(false)
  })

  it('dispatches a resolved run with its input and declared grants, no triage (AC-1)', async () => {
    const { deps: d, executor, publisher } = deps(set([skill('refine', ['github'], ['write'])]))

    const handled = await handleSkillCommand(d, ctx, 'run refine: story 13')

    expect(handled).toBe(true)
    expect(executor.invocations).toEqual([
      {
        channelId: 'C1',
        repo: 'learnn/learnn-tag',
        skill: 'refine',
        input: 'story 13',
        grants: { connectors: ['github'], levels: ['write'] },
      },
    ])
    expect(publisher.replies[0]).toMatchObject({ channelId: 'C1', threadTs: 'T1' })
    expect(publisher.replies[0].text).toContain('story 13')
  })

  it('runs with no initial input when the input is empty (empty-input edge)', async () => {
    const { deps: d, executor } = deps(set([skill('refine')]))

    await handleSkillCommand(d, ctx, 'run refine:')

    expect(executor.invocations[0].input).toBe('')
  })

  it('tells the user an unknown skill is unavailable and runs nothing (AC-3)', async () => {
    const { deps: d, executor, publisher } = deps(set([skill('refine')]))

    const handled = await handleSkillCommand(d, ctx, 'run ghost: anything')

    expect(handled).toBe(true)
    expect(executor.invocations).toEqual([])
    expect(publisher.replies[0].text).toContain('ghost')
    expect(publisher.replies[0].text.toLowerCase()).toContain("isn't available")
  })

  it('lists the runnable skills on `skills`', async () => {
    const { deps: d, publisher } = deps(set([skill('refine'), skill('deploy')]))

    await handleSkillCommand(d, ctx, 'skills')

    expect(publisher.replies[0].text).toContain('refine')
    expect(publisher.replies[0].text).toContain('deploy')
  })

  it('reports no runnable skills when the set is empty (system-error edge)', async () => {
    const { deps: d, publisher } = deps(set([]))

    await handleSkillCommand(d, ctx, 'skills')

    expect(publisher.replies[0].text.toLowerCase()).toContain('no runnable skills')
  })
})

describe('SandboxSkillExecutor (drives a provider run, no model)', () => {
  it('starts a job, feeds the input and returns the terminal result', async () => {
    const provider = new InMemoryFakeSandboxProvider()
    const executor = new SandboxSkillExecutor(provider)

    const run = executor.run({
      channelId: 'C1',
      repo: 'learnn/learnn-tag',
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
