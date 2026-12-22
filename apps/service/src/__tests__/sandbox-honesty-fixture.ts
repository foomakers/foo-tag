import { expect } from 'vitest'
import type { SandboxJobStatus, SandboxProvider } from '@learnn/execution'
import { createLogger } from '@learnn/shared'
import { openSandboxConversation } from '@learnn/session/test-utils'
import { InMemoryObjectStore } from '@learnn/integrity'
import { publishCompletedRun } from '../sandbox-result.js'
import { type ProgressMessage, recordingProgress } from '@learnn/slack/test-utils'
import { type Db, openTestDb, sqlitePorts } from '@learnn/storage-sqlite'

type Scenario =
  | SandboxJobStatus
  | 'preview-error'
  | 'later-error'
  | 'preview-deleted'
  | 'dropped'
  | 'ledger-error'
  | 'receipt-error'
  | 'receipt-deleted'
  | 'unsaved'
  | 'mismatch'
  | 'refused'
  | 'deleted'
  | 'replay'
const target = { channelId: 'C1', threadTs: '1.1' }
const jobId = 'job-19'

function state(db: Db) {
  return {
    verified: !!db.prepare('SELECT 1 FROM manifests WHERE run_id=? AND verified=1').get(jobId),
    published: !!db.prepare('SELECT 1 FROM published_results WHERE run_id=?').get(jobId),
  }
}

function database(db: Db, scenario: Scenario) {
  if (scenario === 'replay')
    db.prepare('INSERT INTO published_results(run_id) VALUES (?)').run(jobId)
  // A JS counter survives even a refused insert or a rolled-back transaction.
  const writes: string[] = []
  db.function('attempt', (table: string) => {
    writes.push(table)
    return 0
  })
  for (const [table, failure] of [
    ['manifests', 'unsaved'],
    ['published_results', 'ledger-error'],
  ] as const) {
    db.exec(`CREATE TEMP TRIGGER trace_${table} BEFORE INSERT ON ${table} BEGIN
      SELECT attempt('${table}');
      ${scenario === failure ? "SELECT RAISE(FAIL, 'disk full');" : ''}
      END`)
  }
  return writes
}

type Stream = { phase: 'startup' | 'preview' | 'terminal'; output: string }
export type Edit = Stream & ReturnType<typeof state> & { fields: string[] }

function refused(scenario: Scenario, edit: Edit, previews: number) {
  switch (scenario) {
    case 'preview-error':
      return edit.phase === 'preview' && previews === 1
    case 'later-error':
    case 'preview-deleted':
      return edit.phase === 'preview' && previews === 2
    case 'refused':
    case 'deleted':
      return edit.verified
    case 'receipt-error':
    case 'receipt-deleted':
      return edit.published
    default:
      return false
  }
}

function slack(db: Db, scenario: Scenario, stream: Stream) {
  const attempted: Edit[] = []
  const delivered: Edit[] = []
  let rejected = false
  let previews = 0
  function capture(m: ProgressMessage) {
    expect(m.blocks).toHaveLength(1)
    expect(m.text.length).toBeLessThanOrEqual(40000)
    expect(m.blocks[0]!.text.text.length).toBeLessThanOrEqual(3000)
    const edit = { ...stream, ...state(db), fields: [m.text, m.blocks[0]!.text.text] }
    attempted.push(edit)
    if (edit.phase === 'preview') previews++
    if (!rejected && refused(scenario, edit, previews)) {
      rejected = true
      if (scenario.endsWith('deleted'))
        throw Object.assign(new Error('deleted'), { data: { error: 'message_not_found' } })
      throw new Error('edit refused')
    }
    delivered.push(edit)
  }
  return { ...recordingProgress({ postMessage: capture, update: capture }), attempted, delivered }
}

function sandbox(
  chunks: string[],
  scenario: Scenario,
  stream: Stream,
  stops: string[],
): SandboxProvider {
  const status = scenario === 'failed' || scenario === 'stopped' ? scenario : 'completed'
  return {
    startJob: async () => ({ jobId }),
    sendInput: async () => {},
    async stop(id) {
      stops.push(id)
    },
    async *events() {
      yield { type: 'started', jobId }
      stream.phase = 'preview'
      try {
        for (const text of chunks) {
          stream.output += text
          yield { type: 'output', jobId, text }
        }
        if (scenario === 'dropped') throw new Error('stream dropped')
      } finally {
        stream.phase = 'terminal'
      }
    },
    result: async () => ({ jobId, status, output: chunks.join('') }),
  }
}

/** A store that reads the manifest back altered, as a corrupt archive would. */
class CorruptingStore extends InMemoryObjectStore {
  override async get(key: string) {
    return key.endsWith('/manifest.json') ? '{}' : super.get(key)
  }
}

const errors: Partial<Record<Scenario, string>> = {
  'preview-error': 'edit refused',
  'later-error': 'edit refused',
  dropped: 'stream dropped',
  'ledger-error': 'disk full',
  'receipt-error': 'edit refused',
}

export async function run(
  chunks: string[],
  scenario: Scenario,
  { startup = true, publisher = true } = {},
) {
  const db = openTestDb()
  try {
    const publish = publishCompletedRun(
      sqlitePorts(db),
      scenario === 'mismatch' ? new CorruptingStore() : new InMemoryObjectStore(),
    )
    const writes = database(db, scenario)
    const stream: Stream = { phase: 'startup', output: '' }
    const { progress, attempted, delivered, posts, updates } = slack(db, scenario, stream)
    const stops: string[] = []
    const provider = sandbox(chunks, scenario, stream, stops)
    const outcome = await openSandboxConversation(
      {
        provider,
        progress,
        logger: createLogger('silent'),
        publishCompleted: publisher ? publish : undefined,
      },
      { channelId: target.channelId, repo: 'org/repo', prompt: 'report' },
      target,
      startup ? Promise.resolve() : undefined,
    )
    if (!outcome.ok) throw new Error(outcome.notice)
    const error = errors[scenario]
    if (error) {
      await expect(outcome.conversation.done).rejects.toThrow(error)
      expect(stops).toEqual([jobId])
    } else await outcome.conversation.done
    expect(posts).toMatchObject([{ channel: 'C1', thread_ts: '1.1' }])
    for (const m of updates) expect(m).toMatchObject({ channel: 'C1', ts: '2.1' })
    const saves = db
      .prepare("SELECT status,detail FROM operations WHERE run_id=? AND type='save'")
      .all(jobId)
    const manifests = db
      .prepare('SELECT manifest_json,verified FROM manifests WHERE run_id=?')
      .all(jobId)
    return { attempted, delivered, writes, saves, manifests, ...state(db) }
  } finally {
    db.close()
  }
}

export const limits = [3000, 40000] as const

export async function rendered(text: string) {
  const { progress, posts, updates } = recordingProgress()
  await progress.update(target, '2.1', text)
  expect(posts).toHaveLength(0)
  expect(updates).toHaveLength(1)
  const edit = updates[0]!
  expect(edit).toMatchObject({ channel: target.channelId, ts: '2.1' })
  expect(edit.blocks).toHaveLength(1)
  const section = edit.blocks[0]!.text.text
  for (const limit of limits) {
    const field = limit === 3000 ? section : edit.text
    expect(field.length).toBeLessThanOrEqual(limit)
    expect(field.isWellFormed()).toBe(true)
  }
  return [edit.text, section]
}
