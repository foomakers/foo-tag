import { describe, it, expect } from 'vitest'
import { createLogger } from '@learnn/shared'
import { triageMention } from '../triage/route.js'
import { FakeAnthropicClient, scriptCoordinator, recordingLogger } from '../test-utils/index.js'

const logger = createLogger('silent')
const corr = { eventId: 'Ev1' }

describe('triageMention (T-3, T-4, T-5)', () => {
  it('bypasses triage for a deterministic command without calling the model (AC-3)', async () => {
    const anthropic = new FakeAnthropicClient({ reply: 'unused' })
    const outcome = await triageMention({ anthropic, logger }, 'run refine: #13', corr)
    expect(outcome).toEqual({ kind: 'bypass' })
    expect(anthropic.prompts).toEqual([])
  })

  it('asks for clarification on an empty mention', async () => {
    const anthropic = new FakeAnthropicClient({ reply: 'unused' })
    const outcome = await triageMention({ anthropic, logger }, '   ', corr)
    expect(outcome).toEqual({ kind: 'clarify' })
    expect(anthropic.prompts).toEqual([])
  })

  it('routes an answerable request to the answer path (AC-1)', async () => {
    const anthropic = scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' } })
    const outcome = await triageMention({ anthropic, logger }, 'what is the latest release?', corr)
    expect(outcome).toEqual({ kind: 'answer' })
  })

  it('routes a needs-sandbox request to the deferral (AC-2)', async () => {
    const anthropic = scriptCoordinator({
      verdict: { verdict: 'needs-sandbox', confidence: 'high', deferred: 'change the code' },
    })
    const outcome = await triageMention({ anthropic, logger }, 'fix the bug', corr)
    expect(outcome).toEqual({ kind: 'sandbox-needed', deferred: 'change the code' })
  })

  it('routes a mixed request to the mixed outcome', async () => {
    const anthropic = scriptCoordinator({
      verdict: { verdict: 'mixed', confidence: 'high', deferred: 'open a PR' },
    })
    const outcome = await triageMention({ anthropic, logger }, 'show README and open a PR', corr)
    expect(outcome).toEqual({ kind: 'mixed', deferred: 'open a PR' })
  })

  it('degrades a coordinator failure to a graceful notice (edge case)', async () => {
    const anthropic = new FakeAnthropicClient({ fail: true })
    const outcome = await triageMention({ anthropic, logger }, 'some question', corr)
    expect(outcome).toEqual({ kind: 'notice' })
  })

  it('records the triage outcome in a structured log (T-5, KPI)', async () => {
    const { logger: capture, records } = recordingLogger()
    const anthropic = scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' } })
    await triageMention({ anthropic, logger: capture }, 'what is the latest release?', corr)
    expect(records.map(r => r.obj)).toContainEqual(
      expect.objectContaining({ event: 'triage.decision', outcome: 'answer', eventId: 'Ev1' }),
    )
  })
})
