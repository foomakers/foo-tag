import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { openTestDb, sqlitePorts } from './index.js'

it('a database from before thread sandboxes opens, and keeps its checkpoints', async () => {
  const old = openTestDb()
  const checkpoint = {
    ...{ conversation: 'c', runId: 'r', sessionId: 's', startedAt: 1, continuation: 0 },
    ...{ answeredToolIds: [], posted: false },
  }
  await sqlitePorts(old).execution.runCheckpoints.put(checkpoint)
  old.exec('DROP TABLE thread_sandboxes')
  const db = new Database(old.serialize())
  const { runCheckpoints, threadSandboxes } = sqlitePorts(db).execution
  expect(await threadSandboxes.list()).toEqual([])
  expect(await runCheckpoints.get('c', 'r')).toEqual(checkpoint)
})
