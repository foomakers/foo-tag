import { makeTestConfig, openTestDb } from '@learnn/shared/test-utils'
import { startSkillAdmission, type SkillExecutor } from '../skills/dispatch.js'
import { FakeSkillExecutor } from './fake-skill-executor.js'
import { recordingLogger } from './recording-logger.js'
import { type ConversationPublisher } from '@learnn/shared'

export function testAdmission(
  publisher: ConversationPublisher,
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
