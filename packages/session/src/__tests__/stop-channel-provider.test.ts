import { expect, it } from 'vitest'
import {
  makeTestConfig,
  FakeConversationPublisher,
  makeChannelMessage,
  withChannels,
} from '@learnn/shared/test-utils'
import { openTestDb, SqliteInputStore } from '@learnn/storage-sqlite'
import { createLogger } from '@learnn/shared'
import { type ProgressSink } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import {
  InMemoryFakeSandboxProvider,
  InMemoryRunCapabilityStore,
} from '@learnn/execution/test-utils'
import { handleMention } from '../pipeline.js'
import { openSandboxConversation } from '../sandbox-conversation.js'
import type { JobState } from '../stop-resume.js'
import { scriptCoordinator } from '../test-utils/index.js'

// US-40 F6: a thread `stop` reaches the provider of the job's channel.
const sink: ProgressSink = { open: async () => 'ts', update: async () => {} }
const logger = createLogger('silent')

it('F6: stop passes the job channel to the provider', async () => {
  const map = new Map<string, JobState>()
  const jobs = {
    get: (t: string) => map.get(t) ?? null,
    set: (t: string, j: JobState) => void map.set(t, j),
  }
  const execution = new InMemoryRunCapabilityStore()
  const sandbox = new InMemoryFakeSandboxProvider()
  const calls: [string, string][] = []
  const outcome = await openSandboxConversation(
    { provider: sandbox, progress: sink, logger, jobs, execution },
    { channelId: 'C2', repo: 'org/b', prompt: 'do it' },
    { teamId: 'T1', channelId: 'C2', threadTs: '1.1' },
  )
  if (!outcome.ok) throw new Error('expected an open conversation')
  await handleMention(
    {
      ...withChannels(
        makeTestConfig({
          channels: [
            { channelId: 'C1', repo: 'org/a', allowlist: ['U_ALICE'], admins: [] },
            { channelId: 'C2', repo: 'org/b', allowlist: ['U_ALICE'], admins: [] },
          ],
        }),
      ),
      allowlist: { isAllowed: () => true },
      inputs: new SqliteInputStore(openTestDb()),
      anthropic: scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' } }),
      publisher: new FakeConversationPublisher(),
      backlog: new FakeGitHubBacklogApi({ issues: [] }),
      logger,
      execution,
      jobs,
      commandAllowlist: ['U_ALICE'],
      provider: {
        stop: async (jobId, channelId) => {
          calls.push([jobId, channelId])
          await sandbox.stop(jobId)
        },
      },
    },
    makeChannelMessage({
      userId: 'U_ALICE',
      channelId: 'C2',
      threadTs: '1.1',
      ts: '1.2',
      eventId: 'Ev-f6',
      text: 'stop',
    }),
  )
  expect(calls).toEqual([[outcome.conversation.jobId, 'C2']])
})
