import { expect, it } from 'vitest'
import { ManagedAgentsSandboxProvider, type ManagedAgentsEvent } from '@learnn/execution'
import { FakeManagedAgentsSdk } from '@learnn/execution/test-utils'
import { openTestDb } from '@learnn/shared/test-utils'
import { openSandboxConversation } from '../sandbox-conversation.js'
import { SandboxSkillExecutor } from '../skills/dispatch.js'
import { recordingLogger } from '../test-utils/index.js'
import { PilotActivity, readPilotActivity } from './activity.js'
import { SessionTimings, readTimings } from './latency.js'

const request = { channelId: 'C', repo: 'o/r', prompt: 'work' }
const target = { channelId: 'C', threadTs: 'root' }
const invocation = {
  channelId: 'C',
  repo: 'o/r',
  skill: 'refine',
  input: '',
  grants: { connectors: [], levels: [] },
}
const progress = { open: async () => 'anchor', update: async () => {} }
const logger = recordingLogger().logger

it.each([false, true])(
  'waits for Managed Agents startup on both routes (started=%s)',
  async started => {
    const db = openTestDb()
    let now = 100
    const timings = new SessionTimings(db, () => now)
    const activity = new PilotActivity(db)
    const gate = Promise.withResolvers<void>()
    class DelayedSession extends FakeManagedAgentsSdk {
      override async *events(): AsyncIterable<ManagedAgentsEvent> {
        await gate.promise
        if (started) yield { type: 'started' }
        yield { type: 'failed', reason: 'session failed' }
      }
    }
    const provider = new ManagedAgentsSandboxProvider({
      sdk: new DelayedSession(),
      resolveMount: async () => ({ commit: 'abc', skills: [] }),
    })
    const opened = await openSandboxConversation(
      { provider, progress, activity, timings, logger },
      request,
      target,
    )
    if (!opened.ok) throw new Error('expected a session handle')
    const skill = new SandboxSkillExecutor(provider).run(invocation, { activity, timings })
    await new Promise(resolve => setImmediate(resolve))
    const before = readTimings(db)
    now = 145
    gate.resolve()
    await Promise.all([opened.conversation.done, skill])
    expect(readTimings(db)).toEqual(started ? Array(2).fill({ kind: 'ready', ms: 45 }) : [])
    expect(readPilotActivity(db)).toMatchObject({ jobs: 0, skills: started ? 1 : 0 })
    expect(before).toEqual([])
    db.close()
  },
)
