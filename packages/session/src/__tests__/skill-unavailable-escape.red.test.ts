import { describe, it, expect } from 'vitest'
import {
  makeTestConfig,
  FakeConversationPublisher,
  makeChannelMessage,
} from '@learnn/shared/test-utils'
import { createLogger, plainText, untrusted } from '@learnn/shared'
import { openTestDb } from '@learnn/storage-sqlite'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { FakeAnthropicClient } from '../test-utils/index.js'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'

// r2-5: production-shaped deps (no `commands`) echo the user-controlled skill name.
function productionShapedDeps(): {
  deps: MentionPipelineDeps
  publisher: FakeConversationPublisher
  anthropic: FakeAnthropicClient
} {
  const publisher = new FakeConversationPublisher()
  const anthropic = new FakeAnthropicClient({ reply: 'unused' })
  const deps: MentionPipelineDeps = {
    config: makeTestConfig({ commandAllowlist: ['U_HUMAN'] }),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(openTestDb()),
    anthropic,
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
  }
  return { deps, publisher, anthropic }
}

describe('unwired run <skill> marks the echoed skill name untrusted (r2-5)', () => {
  it('r3-g1-w3: a backtick name cannot expose a channel mention in the reply', async () => {
    const { deps, publisher, anthropic } = productionShapedDeps()
    await handleMention(deps, makeChannelMessage({ ts: '920.1', text: 'run x`<!channel>`y: hi' }))
    expect(publisher.replies).toHaveLength(1)
    const text = publisher.replies[0]?.text ?? ''
    expect(text).toContain(`\`${untrusted('x`<!channel>`y')}\``)
    expect(anthropic.prompts).toEqual([])
  })

  it('r3-g1-c2: a plain unknown skill name is still echoed unchanged', async () => {
    const { deps, publisher } = productionShapedDeps()
    await handleMention(deps, makeChannelMessage({ ts: '921.1', text: 'run triage: x' }))
    expect(publisher.replies).toHaveLength(1)
    expect(plainText(publisher.replies[0]?.text ?? '')).toContain('Skill `triage` isn')
  })
})
