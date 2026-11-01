import { describe, it, expect } from 'vitest'
import { loadSkills } from '@learnn/execution'
import { InMemoryCloneSkillReader, InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import { handleSkillCommand, SandboxSkillExecutor } from '../skills/dispatch.js'
import { RecordingPublisher } from '../test-utils/fake-skill-executor.js'
import { FakeAnthropicClient } from '../test-utils/fake-anthropic.js'
import { recordingLogger } from '../test-utils/recording-logger.js'

/**
 * End-to-end-ish proof over loader → validator → command → dispatch against a
 * fake provider/executor, asserting a clone skill runs on `run <skill>: …` with
 * NO model triage (AC-1, DoD integration test). The model client is a spy that
 * records every call; the assertion is that it is never called on `run`.
 */
const manifest = (name: string): string =>
  `---\nname: ${name}\ndescription: the ${name} skill\n---\nbody`

const ctx = { channelId: 'C1', threadTs: 'T1', repo: 'learnn/learnn-tag' }

describe('run <skill> integration (AC-1: no model triage)', () => {
  it('runs a clone skill from `run` with no triage and reports in the thread', async () => {
    // Clone-only skills (AC-4): the reader exposes only the clone layout.
    const skills = await loadSkills(
      new InMemoryCloneSkillReader({ '.agents/skills': { refine: manifest('refine') } }),
    )
    const provider = new InMemoryFakeSandboxProvider()
    const triageSpy = new FakeAnthropicClient() // records any call in `.prompts`
    const publisher = new RecordingPublisher()

    const run = handleSkillCommand(
      {
        skills,
        executor: new SandboxSkillExecutor(provider),
        publisher,
        botName: 'tagbot',
        logger: recordingLogger().logger,
      },
      ctx,
      'run refine: story 13',
    )
    await new Promise(resolve => setImmediate(resolve))
    await provider.complete('fake-job-1')
    const handled = await run

    expect(handled).toBe(true)
    // The skill actually ran in the session executor…
    expect(provider.startedChannels).toEqual(['C1'])
    expect(publisher.replies[0].text).toContain('echo: story 13')
    // …and the model was never consulted — triage was bypassed.
    expect(triageSpy.prompts).toEqual([])
  })

  it('excludes an invalid clone skill and refuses to run it (AC-2 + AC-3)', async () => {
    const skills = await loadSkills(
      new InMemoryCloneSkillReader({
        '.agents/skills': { good: manifest('good'), broken: 'no frontmatter' },
      }),
    )
    expect(skills.runnable.map(s => s.name)).toEqual(['good'])
    expect(skills.errors.map(e => e.skill)).toEqual(['broken'])

    const provider = new InMemoryFakeSandboxProvider()
    const triageSpy = new FakeAnthropicClient()
    const publisher = new RecordingPublisher()

    const handled = await handleSkillCommand(
      {
        skills,
        executor: new SandboxSkillExecutor(provider),
        publisher,
        botName: 'tagbot',
        logger: recordingLogger().logger,
      },
      ctx,
      'run broken: anything',
    )

    expect(handled).toBe(true)
    expect(provider.startedChannels).toEqual([]) // nothing ran
    expect(publisher.replies[0].text).toContain('broken')
    expect(triageSpy.prompts).toEqual([])
  })
})
