import { tmpdir } from 'node:os'
import { ConnectorStateStore } from '@learnn/connectors'
import { expect, it } from 'vitest'
import { RunTracker } from '@learnn/execution'
import { SandboxQueue } from '../sandbox-queue.js'
import { startSkillAdmission, type SkillJob } from '../skills/dispatch.js'
import { FakeSkillExecutor, RecordingPublisher, recordingLogger } from '../test-utils/index.js'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

it('r4-1 conversation sandboxes and skill runs draw on one budget of four', async () => {
  const tracker = new RunTracker()
  const queue = new SandboxQueue(tracker)
  const gate = Promise.withResolvers<void>()
  let running = 0
  let peak = 0
  const work = async () => {
    peak = Math.max(peak, ++running + tracker.counts().skill)
    await gate.promise
    running--
  }
  const skills = [tracker.begin('skill'), tracker.begin('skill')]
  const runs = Array.from({ length: 4 }, () => queue.run(work))
  await tick()
  expect(running).toBe(2)
  skills.pop()?.()
  await tick()
  expect(running).toBe(3)
  expect(tracker.sandboxes()).toBe(4)
  gate.resolve()
  await Promise.all(runs)
  expect(peak).toBeLessThanOrEqual(4)
  skills.pop()?.()
  expect(tracker.sandboxes()).toBe(0)
})

it('r4-1 a freed conversation slot starts the oldest queued skill', async () => {
  const db = openTestDb()
  const tracker = new RunTracker()
  const queue = new SandboxQueue(tracker)
  const executor = new FakeSkillExecutor()
  const gate = Promise.withResolvers<void>()
  const held = Array.from({ length: 4 }, () => queue.run(() => gate.promise))
  const job: SkillJob = {
    channelId: 'C1',
    userId: 'U1',
    threadTs: 'T1',
    repo: 'o/r',
    skill: 'refine',
    input: 'x',
    grants: { connectors: [], levels: [] },
  }
  db.prepare('INSERT INTO queued_jobs (job_ref, payload) VALUES (?, ?)').run(
    'A',
    JSON.stringify(job),
  )
  await startSkillAdmission({
    store: sessionStore(db),
    connectorState: new ConnectorStateStore(db),
    dataDir: tmpdir(),
    tracker,
    channels: [{ channelId: 'C1', repo: 'o/r' }],
    skills: {
      runnable: [
        {
          name: 'refine',
          path: '.agents/skills/refine/SKILL.md',
          frontmatter: { name: 'refine', description: 'r', connectors: [], levels: [] },
        },
      ],
      errors: [],
    },
    limits: { minDiskBytes: 0, minMemoryBytes: 0 },
    publisher: new RecordingPublisher(),
    executor,
    botName: 'tagbot',
    logger: recordingLogger().logger,
  })
  await tick()
  expect(executor.invocations).toHaveLength(0)
  gate.resolve()
  await Promise.all(held)
  await tick()
  expect(executor.invocations).toHaveLength(1)
})

it.each([
  ['revoked', false, 0],
  ['still allowed', true, 1],
])('r4-2 a queued skill whose requester is %s at dequeue', async (_name, allowed, runs) => {
  const db = openTestDb()
  const executor = new FakeSkillExecutor()
  const publisher = new RecordingPublisher()
  const job: SkillJob = {
    channelId: 'C1',
    userId: 'U1',
    threadTs: 'T1',
    repo: 'o/r',
    skill: 'refine',
    input: 'x',
    grants: { connectors: [], levels: [] },
  }
  db.prepare('INSERT INTO queued_jobs (job_ref, payload) VALUES (?, ?)').run(
    'A',
    JSON.stringify(job),
  )
  await startSkillAdmission({
    store: sessionStore(db),
    connectorState: new ConnectorStateStore(db),
    dataDir: tmpdir(),
    allowlist: { isAllowed: () => allowed },
    channels: [{ channelId: 'C1', repo: 'o/r' }],
    skills: {
      runnable: [
        {
          name: 'refine',
          path: '.agents/skills/refine/SKILL.md',
          frontmatter: { name: 'refine', description: 'r', connectors: [], levels: [] },
        },
      ],
      errors: [],
    },
    limits: { minDiskBytes: 0, minMemoryBytes: 0 },
    publisher,
    executor,
    botName: 'tagbot',
    logger: recordingLogger().logger,
  })
  await tick()
  await tick()
  expect(executor.invocations).toHaveLength(runs)
  if (!allowed) expect(publisher.replies.some(r => r.threadTs === 'T1')).toBe(true)
})
