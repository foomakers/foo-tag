import { describe, it, expect, beforeEach } from 'vitest'
import { InMemoryObjectStore, saveRun } from '@learnn/integrity'
import { type Question } from '@learnn/collaboration'
import { jobKey, QuestionBroker, type JobState } from '@learnn/session'
import type { SandboxProvider } from '@learnn/execution'
import { archivingSave, closeClick, lifecycleDeps } from '../lifecycle.js'
import { FakeQuestionPublisher } from '@learnn/shared/test-utils'
import { normalizeBlockAction, receiveBlockAction } from '@learnn/slack'
import {
  openDb,
  runIntegrityMigrations,
  integrityStore,
  SqliteQuestions,
  sqlitePorts,
} from '@learnn/storage-sqlite'

const unused = async (): Promise<never> => {
  throw new Error('unused')
}

const key = jobKey({ teamId: 'T1', channelId: 'C1', threadTs: '1.0' })
const job: JobState = {
  status: 'done',
  blocks: [],
  activeRunId: null,
  queuedInputs: [],
  jobId: 'job-1',
}

describe('close confirmation button', () => {
  let db: ReturnType<typeof openDb>
  let now: number
  let allowlist: string[]
  let jobs: Map<string, JobState>
  let said: string[]
  let logged: unknown[]
  let handled: Promise<void>[]
  let slack: FakeQuestionPublisher
  let broker: QuestionBroker
  let result: SandboxProvider['result']
  let ended: string[]

  beforeEach(() => {
    db = openDb(':memory:')
    runIntegrityMigrations(db)
    now = 100
    result = async () => ({ jobId: 'job-1', status: 'stopped' as const, output: 'partial' })
    allowlist = ['U_REQ']
    jobs = new Map([[key, job]])
    said = []
    logged = []
    handled = []
    ended = []
    slack = new FakeQuestionPublisher()
    const close = closeClick({
      jobs: { get: t => jobs.get(t) ?? null, set: (t, j) => void jobs.set(t, j) },
      commandAllowlist: allowlist,
      save: archivingSave(
        sqlitePorts(db).integrity,
        { result: (...a) => result(...a) },
        new InMemoryObjectStore(),
      ),
      onError: e => void logged.push(e),
      publish: async (_q: Question, text) => void said.push(text),
      endSandbox: async q => void ended.push(jobKey(q)),
    })
    broker = new QuestionBroker({
      questions: new SqliteQuestions(db, () => now),
      publisher: slack,
      admins: () => [],
      permit: close.permit,
      handBack: q => void handled.push(close.handBack(q)),
      now: () => now,
      ttlMs: 1000,
    })
  })

  const issue = async () => {
    await lifecycleDeps(sqlitePorts(db).integrity, () => broker, { result: unused }).confirmClose({
      teamId: 'T1',
      channelId: 'C1',
      threadTs: '1.0',
      jobId: 'job-1',
      requesterId: 'U_REQ',
    })
    return slack.posts[0]!.questionId
  }
  const click = async (user: string, id: number, option: string, ts = '9.1') => {
    const action = normalizeBlockAction({
      team: { id: 'T1' },
      user: { id: user },
      channel: { id: 'C1' },
      container: { message_ts: 'q-1' },
      actions: [{ action_id: `question:${id}:0`, value: option, action_ts: ts }],
    })!
    await receiveBlockAction(broker, action, async () => {})
    await Promise.all(handled)
  }

  it('a stopped run is archived by the click, then closed (F9)', async () => {
    jobs.set(key, { ...job, status: 'open' })
    const id = await issue()
    await click('U_REQ', id, 'Close job')
    expect(jobs.get(key)?.status).toBe('closed')
    const saved = db.prepare('SELECT verified FROM manifests WHERE run_id = ?').get('job-1')
    expect(saved).toEqual({ verified: 1 })
  })

  it('issuing the button archives nothing', async () => {
    await issue()
    expect(slack.posts[0]?.options).toEqual(['Close job', 'Cancel'])
    expect(jobs.get(key)?.status).toBe('done')
  })

  it('an authorized click archives after a verified save', async () => {
    await saveRun(integrityStore(db), { runId: 'job-1', output: 'result', workspace: [] })
    const id = await issue()
    await click('U_REQ', id, 'Close job')
    expect(jobs.get(key)?.status).toBe('closed')
    expect(said.at(-1)).toMatch(/is closed/)
    const saved = db.prepare('SELECT verified FROM manifests WHERE run_id = ?').get('job-1')
    expect(saved).toEqual({ verified: 1 })
  })

  it('no verified save of the job output: stays open, never says closed', async () => {
    result = unused
    const id = await issue()
    await click('U_REQ', id, 'Close job')
    expect(jobs.get(key)?.status).toBe('done')
    expect(said.join()).not.toMatch(/is closed/)
    expect(said.at(-1)).toMatch(/NOT closed/)
  })

  it('permission revoked between issue and click: no archive, user told', async () => {
    const id = await issue()
    allowlist.length = 0
    await click('U_REQ', id, 'Close job')
    expect(jobs.get(key)?.status).toBe('done')
    expect(slack.ephemerals.at(-1)?.text).toMatch(/not authorized/)
    expect(handled).toEqual([])
  })

  it('an expired button archives nothing and asks to re-issue close', async () => {
    const id = await issue()
    now = 5000
    await click('U_REQ', id, 'Close job')
    expect(jobs.get(key)?.status).toBe('done')
    expect(slack.ephemerals.at(-1)?.text).toMatch(/Send `close` again/)
  })

  it('an unauthorized clicker changes nothing', async () => {
    const id = await issue()
    await click('U_X', id, 'Close job')
    expect(jobs.get(key)?.status).toBe('done')
    expect(handled).toEqual([])
  })

  it('save failure keeps the job and never says closed', async () => {
    await saveRun(integrityStore(db), { runId: 'job-1', output: 'result', workspace: [] })
    const id = await issue()
    db.exec('DROP TABLE manifests')
    await click('U_REQ', id, 'Close job')
    expect(jobs.get(key)?.status).toBe('done')
    expect(said.at(-1)).toMatch(/NOT closed/)
    expect(said.join()).not.toMatch(/is closed/)
  })

  it('an error after the click is logged and the thread is told (F5)', async () => {
    await saveRun(integrityStore(db), { runId: 'job-1', output: 'result', workspace: [] })
    const id = await issue()
    jobs.set = () => {
      throw new Error('store down')
    }
    await click('U_REQ', id, 'Close job')
    expect(logged).toHaveLength(1)
    expect(said.at(-1)).toMatch(/store down.*NOT closed/)
  })

  it('Cancel leaves the job unchanged', async () => {
    const id = await issue()
    await click('U_REQ', id, 'Cancel')
    expect(jobs.get(key)?.status).toBe('done')
    expect(said.at(-1)).toMatch(/cancelled/)
  })

  it.each([
    ['ends the idle sandbox of a closed job', true],
    ['keeps it when the job stays open', false],
  ])('%s (#165)', async (_, saved) => {
    if (!saved) result = unused
    await click('U_REQ', await issue(), 'Close job')
    expect(ended).toEqual(saved ? [key] : [])
  })
})
