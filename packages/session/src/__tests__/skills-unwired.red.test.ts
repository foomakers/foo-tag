import { testAdmission } from '../test-utils/test-admission.js'
import { describe, it, expect } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { FakeAnthropicClient } from '../test-utils/index.js'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { openTestDb } from '@learnn/storage-sqlite'

// r0-1: apps/service/src/main.ts builds deps WITHOUT `commands`; a bare `skills`
// mention must still be answered (AC-3), never silently dropped.
function productionShapedDeps(): {
  deps: MentionPipelineDeps
  publisher: FakeSlackPublisher
  anthropic: FakeAnthropicClient
} {
  const publisher = new FakeSlackPublisher()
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

const answered = /Runnable skills:|No runnable skills/

describe('skills command with production-shaped deps (r0-1)', () => {
  it('r2-g1-w1: bare skills posts exactly one skills reply, no model call', async () => {
    const { deps, publisher, anthropic } = productionShapedDeps()
    await handleMention(deps, makeMentionEvent({ ts: '910.1', text: '<@U_BOT> skills' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toMatch(answered)
    expect(anthropic.prompts).toEqual([])
  })

  it('r2-g1-w2: case-insensitive Skills with surrounding space is answered too', async () => {
    const { deps, publisher } = productionShapedDeps()
    await handleMention(deps, makeMentionEvent({ ts: '911.1', text: '<@U_BOT>  Skills ' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toMatch(answered)
  })

  it('r2-g1-w3: run <skill>: <input> with commands unwired is answered once, no model call', async () => {
    const { deps, publisher, anthropic } = productionShapedDeps()
    await handleMention(deps, makeMentionEvent({ ts: '914.1', text: '<@U_BOT> run triage: x' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text.length).toBeGreaterThan(0)
    expect(anthropic.prompts).toEqual([])
  })

  it('r2-g1-c1: wired commands still list runnable skills with connectors', async () => {
    const { deps, publisher } = productionShapedDeps()
    deps.commands = {
      skills: {
        runnable: [{ name: 'triage', frontmatter: { connectors: ['github'], levels: [] } }],
        errors: [],
      } as never,
      admission: await testAdmission(publisher),
    }
    await handleMention(deps, makeMentionEvent({ ts: '912.1', text: '<@U_BOT> skills' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('Runnable skills:')
    expect(publisher.replies[0]?.text).toContain('connectors: github')
  })

  it('r2-g1-c2: free text mentioning skills is not a command and reaches triage', async () => {
    const { deps, anthropic } = productionShapedDeps()
    await handleMention(
      deps,
      makeMentionEvent({ ts: '913.1', text: '<@U_BOT> what skills are great?' }),
    )
    expect(anthropic.prompts.length).toBeGreaterThan(0)
  })
})
