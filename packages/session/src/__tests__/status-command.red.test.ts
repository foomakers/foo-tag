import { testAdmission } from '../test-utils/test-admission.js'
import { describe, it, expect } from 'vitest'
import {
  makeTestConfig,
  FakeConversationPublisher,
  makeChannelMessage,
} from '@learnn/shared/test-utils'
import { openTestDb } from '@learnn/storage-sqlite'
import { createLogger } from '@learnn/shared'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { FakeAnthropicClient } from '../test-utils/index.js'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'

// r0-1: apps/service/src/main.ts builds deps WITHOUT `commands`; a bare status
// mention must still be answered deterministically. r0-2: the status request must
// not count itself as a pending input.
function productionShapedDeps(): {
  deps: MentionPipelineDeps
  publisher: FakeConversationPublisher
  anthropic: FakeAnthropicClient
} {
  const publisher = new FakeConversationPublisher()
  const anthropic = new FakeAnthropicClient({ reply: 'unused' })
  const deps: MentionPipelineDeps = {
    config: makeTestConfig(),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(openTestDb()),
    anthropic,
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
  }
  return { deps, publisher, anthropic }
}

describe('status command (r0-1, r0-2)', () => {
  it('r1-g1-w1: status with production-shaped deps (no commands) posts exactly one status reply (r0-1)', async () => {
    const { deps, publisher, anthropic } = productionShapedDeps()
    await handleMention(deps, makeChannelMessage({ ts: '900.1', text: 'status' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('Pending inputs:')
    expect(publisher.replies[0]?.text).toContain('Cost: not tracked yet')
    expect(anthropic.prompts).toEqual([])
  })

  it('r1-g1-w2: a fresh thread whose only input is status reports zero pending (r0-2)', async () => {
    const { deps, publisher } = productionShapedDeps()
    deps.commands = {
      skills: { runnable: [], errors: [] },
      admission: await testAdmission(publisher),
    }
    await handleMention(deps, makeChannelMessage({ ts: '900.1', text: 'status' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('Pending inputs: 0')
  })

  it('r1-g1-w3: production-shaped status in a fresh thread also reports zero pending (r0-1+r0-2)', async () => {
    const { deps, publisher } = productionShapedDeps()
    await handleMention(deps, makeChannelMessage({ ts: '901.1', text: 'status' }))
    expect(publisher.replies[0]?.text).toContain('Pending inputs: 0')
  })

  it('r1-g1-c1: with commands wired, skills still replies with the none-available notice', async () => {
    const { deps, publisher } = productionShapedDeps()
    deps.commands = {
      skills: { runnable: [], errors: [] },
      admission: await testAdmission(publisher),
    }
    await handleMention(deps, makeChannelMessage({ ts: '902.1', text: 'skills' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('No runnable skills')
  })

  it('r1-g1-w5: commands wired, status in a thread with one other pending input counts only the other (r0-2)', async () => {
    const { deps, publisher } = productionShapedDeps()
    deps.commands = {
      skills: { runnable: [], errors: [] },
      admission: await testAdmission(publisher),
    }
    deps.inputs.register({
      teamId: 'T1',
      channelId: 'C_LEARNN_TAG',
      eventId: 'EvOther',
      threadTs: '903.1',
      text: 'earlier',
    })
    await handleMention(
      deps,
      makeChannelMessage({ ts: '903.1', eventId: 'EvStatus', text: 'status' }),
    )
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('Pending inputs: 1')
  })

  it('r1-g1-w6: production-shaped, status in a thread with one other pending input counts only the other (r0-1+r0-2)', async () => {
    const { deps, publisher } = productionShapedDeps()
    deps.inputs.register({
      teamId: 'T1',
      channelId: 'C_LEARNN_TAG',
      eventId: 'EvOther',
      threadTs: '904.1',
      text: 'earlier',
    })
    await handleMention(
      deps,
      makeChannelMessage({ ts: '904.1', eventId: 'EvStatus', text: 'status' }),
    )
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('Pending inputs: 1')
  })
})
