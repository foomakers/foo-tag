import { tmpdir } from 'node:os'
import { RunTracker, type SkillSet } from '@learnn/execution'
import { openTestDb, sessionStore, SqliteConnectorState } from '@learnn/storage-sqlite'
import { describe, expect, it } from 'vitest'
import { startSkillAdmission, type SkillJob } from '../skills/dispatch.js'
import { RecordingPublisher } from '../test-utils/fake-skill-executor.js'
import { recordingLogger } from '../test-utils/recording-logger.js'

const ROOMY = { freeDiskBytes: 1e12, freeMemoryBytes: 1e12 }
const skills: SkillSet = {
  runnable: [
    {
      name: 'refine',
      path: '.agents/skills/refine/SKILL.md',
      frontmatter: { name: 'refine', description: 'd', connectors: [], levels: [] },
    },
  ],
  errors: [],
}
const job = (n: number): SkillJob => ({
  teamId: 'T1',
  channelId: 'C1',
  threadTs: `${n}.0`,
  repo: 'o/r',
  skill: 'refine',
  input: 'secret',
  grants: { connectors: [], levels: [] },
})

type Store = ReturnType<typeof sessionStore>

async function setup(over: Partial<Store> = {}) {
  const db = openTestDb()
  const store: Store = { ...sessionStore(db), ...over }
  const resources = { current: ROOMY }
  const finish: (() => void)[] = []
  const admission = await startSkillAdmission(
    {
      store,
      dataDir: tmpdir(),
      connectorState: new SqliteConnectorState(db),
      tracker: new RunTracker(),
      limits: { minDiskBytes: 100, minMemoryBytes: 100 },
      logger: recordingLogger().logger,
      channels: [{ channelId: 'C1', repo: 'o/r', allowlist: [], admins: [] }],
      skills,
      executor: {
        run: async (_invocation, _ctx, started) => {
          await started?.()
          await new Promise<void>(resolve => finish.push(resolve))
          return { status: 'stopped', output: '' }
        },
      },
      publisher: new RecordingPublisher(),
      botName: 'tagbot',
    },
    () => resources.current,
  )
  const submit = (n: number) =>
    admission.submit({ ref: `r${n}`, kind: 'skill' as const, payload: job(n) })
  const states = async () => {
    const read = await store.threadRuns()
    return Object.fromEntries((read.available ? read.value : []).map(r => [r.threadTs, r.state]))
  }
  return { store, submit, states, finish, resources }
}
const four = { '1.0': 'running', '2.0': 'running', '3.0': 'running', '4.0': 'running' }

describe('thread run records (#160)', () => {
  it('follow a skill from the queue to its end', async () => {
    const { store, submit, states, finish } = await setup()
    for (const n of [1, 2, 3, 4, 5]) await submit(n)
    await expect.poll(states).toEqual({ ...four, '5.0': 'queued' })
    const read = await store.threadRuns()
    expect(JSON.stringify(read)).not.toContain('secret')
    expect(read.available && read.value.find(r => r.threadTs === '5.0')).toEqual({
      id: 'r5',
      teamId: 'T1',
      channelId: 'C1',
      threadTs: '5.0',
      state: 'queued',
      at: expect.stringMatching(/^\d{4}-.*Z$/),
    })

    finish[0]?.()
    await expect
      .poll(states)
      .toEqual({ '2.0': 'running', '3.0': 'running', '4.0': 'running', '5.0': 'running' })
    await expect.poll(() => finish.length).toBe(5)
    for (const end of finish) end()
    await expect.poll(states).toEqual({})
  })

  it('is written before the caller of an immediate run gets its end', async () => {
    const { submit, states, finish } = await setup()
    const outcome = await submit(1)
    await expect.poll(() => finish.length).toBe(1)
    finish[0]?.()
    if (outcome.kind === 'started') await outcome.done
    expect(await states()).toEqual({})
  })

  it('drops a queued job refused when its turn comes', async () => {
    const { submit, states, finish, resources } = await setup()
    for (const n of [1, 2, 3, 4, 5]) await submit(n)
    await expect.poll(() => finish.length).toBe(4)
    resources.current = { freeDiskBytes: 0, freeMemoryBytes: 0 }
    finish[0]?.()
    await expect.poll(states).toEqual({ '2.0': 'running', '3.0': 'running', '4.0': 'running' })
  })

  it('never stops a run when a record cannot be written', async () => {
    const down = () => Promise.reject(new Error('store down'))
    const { submit, finish } = await setup({ putThreadRun: down, endThreadRun: down })
    const outcome = await submit(1)
    await expect.poll(() => finish.length).toBe(1)
    finish[0]?.()
    expect(outcome.kind).toBe('started')
    if (outcome.kind === 'started') await expect(outcome.done).resolves.toBeUndefined()
  })
})
