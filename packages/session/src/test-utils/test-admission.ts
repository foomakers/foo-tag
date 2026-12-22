import { makeTestConfig } from '@learnn/shared/test-utils'
import { startSkillAdmission, type SkillExecutor } from '../skills/dispatch.js'
import { FakeSkillExecutor } from './fake-skill-executor.js'
import { recordingLogger } from './recording-logger.js'
import { type ConversationPublisher } from '@learnn/shared'
import { ConnectorStateStore } from '@learnn/connectors'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'
import { tmpdir } from 'node:os'

export async function testAdmission(
  publisher: ConversationPublisher,
  executor: SkillExecutor = new FakeSkillExecutor(),
) {
  const db = openTestDb()
  return startSkillAdmission({
    store: sessionStore(db),
    connectorState: new ConnectorStateStore(db),
    dataDir: tmpdir(),
    channels: makeTestConfig().channels,
    skills: { runnable: [], errors: [] },
    limits: { minDiskBytes: 0, minMemoryBytes: 0 },
    publisher,
    executor,
    botName: 'tagbot',
    logger: recordingLogger().logger,
  })
}
