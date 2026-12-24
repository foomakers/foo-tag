import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { createLogger, plainText } from '@learnn/shared'
import {
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
  withChannels,
} from '@learnn/shared/test-utils'
import { openTestDb, SqliteInputStore } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { BudgetRefusal } from '../coordinator.js'
import { handleMention } from '../pipeline.js'
import { FakeToolClient, isClassifyPrompt } from '../test-utils/index.js'

const channelId = 'C_CHAT_ONLY'
const answerable = { verdict: 'answerable', confidence: 'high' }
const mixed = { verdict: 'mixed', confidence: 'high', deferred: 'the code change' }
const lost = { id: 7, type: 'crm.create', keyed: false }
const notice = /1 uncertain operation .*\n• #7 `crm\.create`/

/** A turn whose one write ends as `uncertain`; `failure` strikes the model after that write. */
async function reply({
  verdict = answerable as Record<string, unknown>,
  uncertain = [lost],
  writes = ['crm.create'],
  failure = undefined as Error | undefined,
} = {}) {
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const anthropic = new FakeToolClient(verdict, [{ name: 'crm__create', input: {} }])
  const toolReply = anthropic.toolReply.bind(anthropic)
  anthropic.toolReply = async (...args) => {
    const answer = await toolReply(...args)
    if (failure) throw failure
    return answer
  }
  const publisher = new FakeConversationPublisher()
  const done: typeof uncertain = []
  const deps = {
    ...withChannels(makeTestConfig({ channels: [{ channelId, allowlist: [], admins: [] }] })),
    allowlist: { isAllowed: () => true, isAdmin: () => false },
    inputs: new SqliteInputStore(db),
    anthropic,
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
    connectorTools: {
      enabledFor: async () => ['crm'],
      writesFor: async () => writes,
      toolsFor: async () => ({
        tools: [{ name: 'crm__create', description: '', inputSchema: { type: 'object' as const } }],
        run: async () => {
          done.push(...uncertain)
          return { ok: false, content: 'the tool answer' }
        },
        uncertain: () => done,
      }),
    },
  }
  await handleMention(deps as never, makeChannelMessage({ channelId, text: 'Create Acme' }))
  const text = plainText(publisher.replies.map(r => r.text).join('\n---\n'))
  return { text, triagePrompt: anthropic.prompts.find(isClassifyPrompt) ?? '' }
}

describe('an uncertain write in the reply', () => {
  it.each([
    ['answerable', answerable],
    ['mixed', mixed],
  ])('follows the answer, whatever the model wrote (%s)', async (_, verdict) => {
    const { text } = await reply({ verdict })
    expect(text).toContain('the tool answer')
    expect(text).toMatch(notice)
  })

  it.each([
    ['fails', new Error('provider down')],
    ['runs out of budget', new BudgetRefusal({ reason: 'daily budget' } as never)],
  ])('is stated also when the model then %s', async (_, failure) => {
    expect((await reply({ failure })).text).toMatch(notice)
  })

  it('leaves the reply alone when every write settled', async () => {
    expect((await reply({ uncertain: [] })).text).not.toMatch(/uncertain/)
  })
})

describe('triage of Connector writes', () => {
  it('names the enabled writes as answerable', async () => {
    const { triagePrompt } = await reply({ writes: ['crm.create', 'linear.CreateIssue'] })
    expect(triagePrompt).toMatch(/crm\.create, linear\.CreateIssue.*"answerable"/)
  })

  it('is unchanged when none is enabled', async () => {
    const { triagePrompt } = await reply({ writes: [] })
    expect(triagePrompt).toContain('Read-only Connectors enabled for this channel: crm.')
    expect(triagePrompt).toContain('writes to them are not.')
  })
})
