import { describe, expect, it } from 'vitest'
import {
  isModelInput,
  presentError,
  presentUnauthorized,
  verifyLinkToken,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { createLogger, plainText, type IdentityLinkStore } from '@learnn/shared'
import {
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
  withChannels,
} from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'

const signingKey = 'k'.repeat(32)
const link = { signingKey, consoleUrl: 'https://console.example', ttlMs: 600_000 }
const account = { id: 'g-1', email: 'ada@example.com' }
const chatOnly = { channelId: '-1001', allowlist: [], admins: [] }

function setup(over: { link?: undefined; identityLinks?: Partial<IdentityLinkStore> } = {}) {
  const { collaboration } = openSqliteStorage().ports
  const publisher = new FakeConversationPublisher()
  const base = makeTestConfig({ link, ...('link' in over && { link: over.link }) })
  const store = collaboration.identityLinks
  const deps = {
    ...withChannels({ ...base, channels: [...base.channels, chatOnly] }),
    allowlist: {
      isAllowed: async (_: string, id: string) => id !== 'U_OUT',
      isAdmin: async () => false,
    },
    inputs: collaboration.inputs,
    identityLinks: {
      ...over.identityLinks,
      findByChatUser: over.identityLinks?.findByChatUser ?? (u => store.findByChatUser(u)),
    },
    anthropic: {
      complete: async () => {
        throw new Error('the model must not see a command')
      },
    },
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
  } as unknown as MentionPipelineDeps
  const say = async (over: Parameters<typeof makeChannelMessage>[0] = {}) => {
    await handleMention(deps, makeChannelMessage({ text: 'link', threadTs: '1.0', ...over }))
    return publisher.replies.map(r => ({ ...r, text: plainText(r.text) }))
  }
  return { say, store, inputs: collaboration.inputs }
}
const claimsIn = (text = '') => {
  const token = /https:\/\/console\.example\/link#([\w.-]+)/.exec(text)?.[1] ?? ''
  const result = verifyLinkToken(signingKey, token, Date.now())
  return result.status === 'valid' ? result.claims : result.status
}

describe('`link` in a thread (AC1, AC4)', () => {
  it.each([
    ['Slack', { teamId: 'T1', channelId: 'C_FOO_TAG', userId: 'U_HUMAN' }],
    ['a Telegram chat-only group', { teamId: 'telegram', channelId: '-1001', userId: '42' }],
  ])('answers an allowed member on %s with their link', async (_, from) => {
    const { say, inputs } = setup()
    const [reply, ...more] = await say(from)
    expect(more).toEqual([])
    expect(reply).toMatchObject({ channelId: from.channelId, threadTs: '1.0' })
    expect(claimsIn(reply?.text)).toMatchObject({ ...from, threadTs: '1.0' })
    expect(reply?.text).toMatch(/10 minutes/)
    expect(await inputs.count()).toBe(0)
  })

  it('refuses a member who is not allowed and stays silent in an unknown channel', async () => {
    expect((await setup().say({ userId: 'U_OUT' })).map(r => r.text)).toEqual([
      plainText(presentUnauthorized()),
    ])
    expect(await setup().say({ channelId: 'C_UNKNOWN' })).toEqual([])
  })

  it('names the linked account and issues no link', async () => {
    const { say, store } = setup()
    await store.link({ user: { teamId: 'T1', userId: 'U_HUMAN' }, generation: 0, account })
    const [reply] = await say()
    expect(reply?.text).toContain('ada@example.com')
    expect(reply?.text).not.toContain('ftl1.')
  })

  it('says so when linking is not configured', async () => {
    const [reply] = await setup({ link: undefined }).say()
    expect(reply?.text).toMatch(/not (configured|available)/i)
  })

  it('reports a store failure and issues no link', async () => {
    const down = async () => {
      throw new Error('store down')
    }
    const replies = await setup({ identityLinks: { findByChatUser: down } }).say()
    expect(replies.map(r => r.text)).toEqual([presentError('foo-tag')])
  })

  it('is never model input, whatever thread it is written in', () => {
    expect(isModelInput('link')).toBe(false)
    expect(isModelInput('unlink')).toBe(false)
    expect(isModelInput('unlink the module')).toBe(true)
    expect(isModelInput('link to the docs')).toBe(true)
  })
})
