import { expect, it } from 'vitest'
import { ingestThreadMessage } from '../queue-input.js'
import { FakeResultPublisher } from '@learnn/shared/test-utils'
import { buildFinalResult } from './result-builder.js'
import { publishFinalResult } from './publish-coordinator.js'
import {
  collaborationReads,
  openTestDb,
  SqlitePendingInputs,
  SqliteInputStore,
  runPublishLedgerMigration,
  SqlitePublishLedger,
  type Db,
} from '@learnn/storage-sqlite'

const readCollaborativeRefinements = (db: Db) => collaborationReads(db).collaborativeRefinements()

it('counts distinct authors at verified issue-update publication, once per refinement thread', async () => {
  const db = openTestDb()
  const inputs = new SqliteInputStore(db)
  runPublishLedgerMigration(db)
  const deps = {
    ledger: new SqlitePublishLedger(db),
    publisher: new FakeResultPublisher(),
    saver: { save: async () => ({ verified: true as const }) },
  }
  const thread = { teamId: 'team', channelId: 'channel', threadTs: 'root' }
  const add = (authorId: string, eventId: string, teamId = thread.teamId) =>
    inputs.register({ ...thread, teamId, authorId, eventId, text: 'input' })
  const result = buildFinalResult({
    summary: 'done',
    toolsRead: [],
    writes: [
      { summary: 'updated', kind: 'refinement.issue-updated', issue: { title: 'issue', url: 'u' } },
    ],
  })
  const publish = (runId: string, updated = true) =>
    publishFinalResult(
      { ...thread, runId, result: updated ? result : { ...result, writes: [] }, files: [] },
      deps,
    )
  await add('a', '1')
  await add('a', '2')
  await add('b', '3', 'other-team')
  await publish('single')
  const pending = new SqlitePendingInputs(db)
  const ingest = {
    pending,
    runs: { activeJobId: () => 'job' },
    isAuthorized: () => true,
    botUserId: 'bot',
    publisher: { publishInThread: async () => {} },
  }
  await ingestThreadMessage(ingest, {
    ...thread,
    userId: 'b',
    text: 'revise the criteria',
    ts: '1.1',
  })
  await pending.takePending('job')
  await publish('single')
  await publish('read', false)
  expect(await readCollaborativeRefinements(db)).toBe(0)
  await publish('updated')
  await publish('updated')
  await publish('follow-up')
  expect(await readCollaborativeRefinements(db)).toBe(1)
  db.close()
})

it('keeps the post receipt when measurement fails and retries with the original participants', async () => {
  const db = openTestDb()
  const inputs = new SqliteInputStore(db)
  runPublishLedgerMigration(db)
  const publisher = new FakeResultPublisher()
  const thread = { teamId: 'team', channelId: 'channel', threadTs: 'root' }
  const register = (authorId: string, threadTs = 'root') =>
    inputs.register({ ...thread, threadTs, authorId, eventId: authorId + threadTs, text: 'input' })
  await register('A')
  await register('B')
  await register('A', 'solo')
  const result = buildFinalResult({
    summary: 'updated',
    toolsRead: [],
    writes: [
      { summary: 'updated', kind: 'refinement.issue-updated', issue: { title: 'issue', url: 'u' } },
    ],
  })
  const publish = (runId: string) =>
    publishFinalResult(
      { ...thread, threadTs: runId, runId, result, files: [] },
      {
        ledger: new SqlitePublishLedger(db),
        publisher,
        saver: { save: async () => ({ verified: true as const }) },
      },
    )
  db.exec('ALTER TABLE inputs RENAME COLUMN author_id TO offline_author')
  await expect(publish('root')).resolves.toEqual({ status: 'published' })
  await publish('solo')
  expect(await readCollaborativeRefinements(db)).toBe(0)
  expect(await new SqlitePublishLedger(db).has('root')).toBe(true)
  db.exec('ALTER TABLE inputs RENAME COLUMN offline_author TO author_id')
  await register('B', 'solo')
  expect(await publish('solo')).toEqual({ status: 'already-published' })
  expect(await readCollaborativeRefinements(db)).toBe(0)
  expect(await publish('root')).toEqual({ status: 'already-published' })
  expect(await readCollaborativeRefinements(db)).toBe(1)
  expect(publisher.published).toHaveLength(2)
  db.close()
})

it('keeps queued input when the participant metric cannot be inserted', async () => {
  const db = openTestDb()
  const pending = new SqlitePendingInputs(db)
  db.exec(
    "CREATE TRIGGER reject BEFORE INSERT ON queued_participants BEGIN SELECT RAISE(ABORT, 'unavailable'); END",
  )
  await pending.append('job', 'keep me', {
    teamId: 'T',
    channelId: 'C',
    threadTs: 'root',
    userId: 'U',
    messageTs: '1.1',
  })
  expect(await pending.takePending('job')).toEqual(['keep me'])
  db.close()
})
