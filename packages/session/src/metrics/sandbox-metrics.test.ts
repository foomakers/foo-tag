import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ManagedAgentsSandboxProvider, type ManagedAgentsEvent } from '@learnn/execution'
import { FakeManagedAgentsSdk, InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import { openSandboxConversation } from '../sandbox-conversation.js'
import { SandboxSkillExecutor } from '../skills/dispatch.js'
import { recordingLogger } from '../test-utils/index.js'
import { PilotActivity, readPilotActivity } from './activity.js'
import { SessionTimings, readTimings } from './latency.js'
import { openDb, openTestDb, sessionStore } from '@learnn/storage-sqlite'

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
    const timings = new SessionTimings(sessionStore(db), () => now)
    const activity = new PilotActivity(sessionStore(db))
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
    const before = await readTimings(sessionStore(db))
    now = 145
    gate.resolve()
    await Promise.all([opened.conversation.done, skill])
    expect(await readTimings(sessionStore(db))).toEqual(
      started ? Array(2).fill({ kind: 'ready', ms: 45 }) : [],
    )
    expect(await readPilotActivity(sessionStore(db))).toMatchObject({
      jobs: 0,
      skills: started ? 1 : 0,
    })
    expect(before).toEqual([])
    db.close()
  },
)

it.each(['activity', 'timings', 'both'])(
  'retains both job lifecycles when SQLite rejects %s writes',
  async kind => {
    const dir = mkdtempSync(join(tmpdir(), 'pilot-lock-'))
    const path = join(dir, 'pilot.db')
    const db = openDb(path)
    const writer = openDb(path)
    try {
      db.pragma('busy_timeout = 0')
      const metrics = {
        ...(kind === 'activity' ? {} : { timings: new SessionTimings(sessionStore(db)) }),
        ...(kind === 'timings' ? {} : { activity: new PilotActivity(sessionStore(db)) }),
      }
      const provider = new InMemoryFakeSandboxProvider()
      writer.exec('BEGIN IMMEDIATE')
      const opened = await openSandboxConversation(
        { provider, progress, logger, ...metrics },
        request,
        target,
      )
      if (!opened.ok) throw new Error(opened.notice)
      const { conversation } = opened
      const conversationDone = conversation.done.catch((error: unknown) => error)
      expect(await conversation.send('still running')).toEqual({ ok: true })
      await provider.complete(conversation.jobId)
      const executor = new SandboxSkillExecutor(provider)
      const result = executor
        .run({ ...invocation, input: 'initial input' }, metrics)
        .catch((error: unknown) => error)
      await new Promise(resolve => setImmediate(resolve))
      await provider.complete('fake-job-2')
      expect.soft(await conversationDone).toBeUndefined()
      expect(await result).toMatchObject({ status: 'completed', output: 'echo: initial input' })
      expect(await readTimings(sessionStore(db))).toEqual([])
      expect(await readPilotActivity(sessionStore(db))).toMatchObject({ skills: 0, jobs: 0 })
    } finally {
      writer.close()
      db.close()
      rmSync(dir, { recursive: true })
    }
  },
)

it('records sandbox observations across additive schema changes', async () => {
  const db = openTestDb()
  const activity = new PilotActivity(sessionStore(db))
  const timings = new SessionTimings(sessionStore(db), () => 150)
  db.exec(`ALTER TABLE pilot_jobs ADD COLUMN extra TEXT;
    ALTER TABLE pilot_skills ADD COLUMN extra TEXT;
    ALTER TABLE session_timings ADD COLUMN extra TEXT`)
  await activity.useSkill('o/r', 'refine')
  await activity.completeJob('job')
  await timings.capture('job', 'ready', 100)
  expect(await readPilotActivity(sessionStore(db))).toMatchObject({ jobs: 1, skills: 1 })
  expect(await readTimings(sessionStore(db))).toEqual([{ kind: 'ready', ms: 50 }])
  db.close()
})
