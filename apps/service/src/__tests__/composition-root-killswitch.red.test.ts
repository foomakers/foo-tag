import { describe, it, expect, beforeEach, vi } from 'vitest'
import { jobKey } from '@learnn/session'
import { presentStopConfirmed, presentUnauthorizedCommand } from '@learnn/collaboration'
import type { MentionPipelineDeps, JobState } from '@learnn/session'
import { type ChannelMessage } from '@learnn/shared'
import { makeChannelMessage } from '@learnn/shared/test-utils'

const keyFor = (threadTs: string) => jobKey({ teamId: 'T1', channelId: 'C_FOO_TAG', threadTs })

/**
 * Finding r0-1 (Critical), repair of r2-g1 attempt 1 (rejection v2-1).
 *
 * The r1 remediation wired the stop/resume kill-switch into
 * `handleMention`/`dispatchThreadCommand` but gated the whole dispatch behind
 * OPTIONAL deps (`pipeline.ts:101`: returns false when
 * `execution`/`jobs`/`commandAllowlist` are undefined). The PRODUCTION
 * composition root `apps/service/src/main.ts` builds MentionPipelineDeps inline
 * (`main.ts:30`: `{ config, inputs, anthropic, publisher, backlog, logger }`)
 * with NONE of execution/jobs/commandAllowlist, and `shared/config.ts` carries
 * no allowlist — so in the deployed service every `stop`/`resume` hits the
 * undefined guard, dispatch returns false, control falls through to triage and
 * the run is never revoked.
 *
 * Attempt 1 only read a `buildMentionPipelineDeps` EXPORT symbol and never drove
 * main()'s real dispatch — so it failed at base merely because that export was
 * absent (a missing-export RED), and a dead side seam main() never calls would
 * have turned it green while production stayed broken. These witnesses instead
 * drive the dispatch main() REGISTERS and assert the deps main() ACTUALLY hands
 * handleMention — so each is RED against the CURRENT `main.ts:30` object literal
 * (execution/jobs/commandAllowlist undefined), not against a missing export.
 *
 * Mechanism: the service's only entry point is `main()`, which registers its
 * dispatch with `createSlackApp({ process })`. We mock `createSlackApp` to
 * capture that `process` callback, mock `handleMention` to capture the exact
 * deps main() hands it (and, when armed, run the REAL pipeline through them), and
 * mock `loadConfig` to supply a config carrying the allowlist. The execution and
 * job stores main() composes are long-lived (stop/resume state must persist
 * across separate thread messages), so a capture dispatch and the action
 * dispatch share the same store instances — we seed and spy through them.
 */

const h = vi.hoisted(() => {
  const replies: Array<{ text: string }> = []
  const calls: MentionPipelineDeps[] = []
  return {
    calls,
    replies,
    callThrough: false,
    dispatchRef: {
      current: undefined as ((event: ChannelMessage) => Promise<void>) | undefined,
    },
    realHandleMention: undefined as
      | ((deps: MentionPipelineDeps, event: ChannelMessage) => Promise<void>)
      | undefined,
    publisher: {
      publishInThread: async (reply: {
        channelId: string
        threadTs: string
        text: string
      }): Promise<void> => {
        replies.push({ text: reply.text })
      },
    },
    config: {
      slack: {
        botToken: 'xoxb-test',
        appToken: 'xapp-test',
        signingSecret: 'secret-test',
        botUserId: 'U_BOT',
        botName: 'foo-tag',
      },
      channel: { botUserId: 'U_BOT', botName: 'foo-tag' },
      anthropic: { apiKey: 'sk-test', model: 'claude-test' },
      channels: [
        {
          channelId: 'C_FOO_TAG',
          repo: 'foomakers/foo-tag',
          allowlist: ['U_ALICE', 'U_MALLORY', 'U_HUMAN'],
          admins: [],
        },
      ],
      github: { token: 'ghp-test' },
      dbPath: ':memory:',
      commandAllowlist: ['U_ALICE'],
    },
  }
})

vi.mock('@learnn/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/shared')>()
  return { ...actual, loadConfig: () => h.config as ReturnType<typeof actual.loadConfig> }
})

vi.mock('@learnn/session', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/session')>()
  h.realHandleMention = actual.handleMention
  class StubAnthropicClient {
    async complete(): Promise<string> {
      return ''
    }
  }
  return {
    ...actual,
    RealAnthropicClient: StubAnthropicClient,
    handleMention: async (deps: MentionPipelineDeps, event: ChannelMessage): Promise<void> => {
      h.calls.push(deps)
      if (h.callThrough && h.realHandleMention) await h.realHandleMention(deps, event)
    },
  }
})

vi.mock('@learnn/slack', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/slack')>()
  return {
    ...actual,
    createSlackApp: (deps: { process: (event: ChannelMessage) => Promise<void> }) => {
      h.dispatchRef.current = deps.process
      return { app: { start: async () => undefined }, publisher: h.publisher }
    },
  }
})

const ALLOWLIST = ['U_ALICE']

function openJob(): JobState {
  return { status: 'open', blocks: [], activeRunId: 'run-1', queuedInputs: ['q1'] }
}

/** Boot main(), capture its registered dispatch and the deps it composes. */
async function bootAndCapture(
  captureEvent: ChannelMessage,
): Promise<{ dispatch: (event: ChannelMessage) => Promise<void>; deps: MentionPipelineDeps }> {
  const { main } = await import('../main.js')
  await main()
  const dispatch = h.dispatchRef.current
  if (dispatch === undefined) throw new Error('main() registered no dispatch')
  await dispatch(captureEvent)
  const deps = h.calls.at(-1)
  if (deps === undefined) throw new Error('main() dispatch never called handleMention')
  return { dispatch, deps }
}

describe('production composition root wires the stop/resume kill-switch (finding r0-1)', () => {
  beforeEach(() => {
    h.calls.length = 0
    h.replies.length = 0
    h.callThrough = false
    h.dispatchRef.current = undefined
  })

  it('r0-1-w1: main() hands handleMention composed deps carrying execution, jobs and the config allowlist', async () => {
    const { deps } = await bootAndCapture(
      makeChannelMessage({ eventId: 'Ev-w1', ts: '100.1', text: 'hello' }),
    )

    // RED against main.ts:30 — the inline literal omits all three; this is the
    // production defect, NOT a missing export.
    expect(typeof deps.execution?.revokeCapability).toBe('function')
    expect(typeof deps.jobs?.set).toBe('function')
    expect(deps.commandAllowlist).toEqual(ALLOWLIST)
  })

  it("r0-1-w2: an allowlisted `stop` through main()'s registered dispatch revokes the active run and blocks the job", async () => {
    const { dispatch, deps } = await bootAndCapture(
      makeChannelMessage({ eventId: 'Ev-w2-cap', ts: 'cap.2', text: 'hello' }),
    )

    const { execution, jobs } = deps
    expect(execution, 'main() must compose an execution store into the deps').toBeDefined()
    expect(jobs, 'main() must compose a job store into the deps').toBeDefined()
    if (execution === undefined || jobs === undefined) throw new Error('kill-switch deps unwired')

    jobs.set(keyFor('111.1'), openJob())
    const revokeSpy = vi.spyOn(execution, 'revokeCapability')
    h.callThrough = true

    await dispatch(
      makeChannelMessage({
        userId: 'U_ALICE',
        eventId: 'Ev-w2',
        ts: '111.1',
        text: 'stop',
      }),
    )

    expect(revokeSpy).toHaveBeenCalledWith('run-1')
    expect(await execution.isCapabilityValid('run-1')).toBe(false)
    expect(jobs.get(keyFor('111.1'))?.blocks).toContain('manual_stop')
    expect(jobs.get(keyFor('111.1'))?.queuedInputs).toEqual(['q1'])
    expect(h.replies.at(-1)?.text).toBe(presentStopConfirmed())
  })

  it("r0-1-w3: an unauthorized `stop` through main()'s registered dispatch is refused — no revoke, no state change", async () => {
    const { dispatch, deps } = await bootAndCapture(
      makeChannelMessage({ eventId: 'Ev-w3-cap', ts: 'cap.3', text: 'hello' }),
    )

    const { execution, jobs } = deps
    expect(execution, 'main() must compose an execution store into the deps').toBeDefined()
    expect(jobs, 'main() must compose a job store into the deps').toBeDefined()
    if (execution === undefined || jobs === undefined) throw new Error('kill-switch deps unwired')

    const seeded = openJob()
    jobs.set(keyFor('113.1'), seeded)
    const revokeSpy = vi.spyOn(execution, 'revokeCapability')
    h.callThrough = true

    await dispatch(
      makeChannelMessage({
        userId: 'U_MALLORY',
        eventId: 'Ev-w3',
        ts: '113.1',
        text: 'stop',
      }),
    )

    expect(revokeSpy).not.toHaveBeenCalled()
    expect(jobs.get(keyFor('113.1'))).toEqual(seeded)
    expect(h.replies.at(-1)?.text).toBe(presentUnauthorizedCommand())
  })
})
