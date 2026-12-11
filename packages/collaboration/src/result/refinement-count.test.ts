import { expect, it } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { SqliteInputStore } from '../input.js'
import { FakeResultPublisher } from '../test-utils/fake-slack-publisher.js'
import { buildFinalResult } from './result-builder.js'
import { publishFinalResult } from './publish-coordinator.js'
import {
  runPublishLedgerMigration,
  SqlitePublishLedger,
  readCollaborativeRefinements,
} from './publish-ledger.js'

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
  add('a', '1')
  add('a', '2')
  add('b', '3', 'other-team')
  await publish('single')
  add('b', '4')
  await publish('single')
  await publish('read', false)
  expect(readCollaborativeRefinements(db)).toBe(0)
  await publish('updated')
  await publish('updated')
  await publish('follow-up')
  expect(readCollaborativeRefinements(db)).toBe(1)
  db.close()
})
