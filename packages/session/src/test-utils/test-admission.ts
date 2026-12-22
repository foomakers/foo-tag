import { makeTestConfig } from '@learnn/shared/test-utils'
import type { SlackPublisher } from '@learnn/slack'
import { startSkillAdmission, type SkillExecutor } from '../skills/dispatch.js'
import { FakeSkillExecutor } from './fake-skill-executor.js'
import { recordingLogger } from './recording-logger.js'
import { openTestDb } from '@learnn/storage-sqlite'

export function testAdmission(
  publisher: SlackPublisher,
  executor: SkillExecutor = new FakeSkillExecutor(),
) {
  return startSkillAdmission({
    db: openTestDb(),
    channels: makeTestConfig().channels,
    skills: { runnable: [], errors: [] },
    limits: { minDiskBytes: 0, minMemoryBytes: 0 },
    publisher,
    executor,
    botName: 'tagbot',
    logger: recordingLogger().logger,
  })
}
