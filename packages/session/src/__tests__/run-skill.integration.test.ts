import { testAdmission } from '../test-utils/test-admission.js'
import { describe, it, expect } from 'vitest'
import { loadSkills } from '@learnn/execution'
import { InMemoryCloneSkillReader, InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import { handleSkillCommand, SandboxSkillExecutor } from '../skills/dispatch.js'
import { triageMention } from '../triage/index.js'
import { RecordingPublisher } from '../test-utils/fake-skill-executor.js'
import { FakeAnthropicClient } from '../test-utils/fake-anthropic.js'
import { recordingLogger } from '../test-utils/recording-logger.js'

/**
 * End-to-end-ish proof over loader → validator → command → dispatch against a
 * fake provider/executor, asserting a clone skill runs on `run <skill>: …`
 * (AC-1, DoD integration test). `handleSkillCommand` carries no model surface,
 * so the no-triage property (AC-1) is proven where a model call is a REAL
 * alternative — the mention routing surface `triageMention` — below, not by a
 * spy this dispatch never injects.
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
    const publisher = new RecordingPublisher()

    const run = handleSkillCommand(
      {
        skills,
        admission: await testAdmission(publisher, new SandboxSkillExecutor(provider)),
        publisher,
        inputs: { pendingCount: () => 0 },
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
    const publisher = new RecordingPublisher()

    const handled = await handleSkillCommand(
      {
        skills,
        admission: await testAdmission(publisher, new SandboxSkillExecutor(provider)),
        publisher,
        inputs: { pendingCount: () => 0 },
        botName: 'tagbot',
        logger: recordingLogger().logger,
      },
      ctx,
      'run broken: anything',
    )

    expect(handled).toBe(true)
    expect(provider.startedChannels).toEqual([]) // nothing ran
    expect(publisher.replies[0].text).toContain('broken')
  })
})

describe('AC-1 no model triage, proven where a model call is a real alternative', () => {
  // The routing surface `triageMention` is the one place a `run` command and a
  // free-text mention diverge: the first must bypass the model, the second must
  // consult it. Asserting on the SAME spy across both makes "no triage" a
  // discriminating property — it fails the moment `run` is routed through triage.
  it('bypasses the model on `run`, yet consults it on free-text (same spy)', async () => {
    const spy = new FakeAnthropicClient()
    const logger = recordingLogger().logger

    const runOutcome = await triageMention({ anthropic: spy, logger }, 'run refine: story 13', {
      eventId: 'E1',
    })
    expect(runOutcome.kind).toBe('bypass')
    expect(spy.prompts).toEqual([]) // the model was NOT consulted for `run`

    // Control: a free-text mention DOES reach the model on this very spy —
    // proving the no-triage assertion above is not vacuous.
    await triageMention({ anthropic: spy, logger }, 'what is the status of the release?', {
      eventId: 'E2',
    })
    expect(spy.prompts.length).toBeGreaterThan(0)
  })
})
