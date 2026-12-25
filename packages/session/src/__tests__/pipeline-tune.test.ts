import { describe, expect, it } from 'vitest'
import {
  isModelInput,
  presentError,
  presentUnauthorized,
  verifyLinkToken,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { plainText, type IdentityLinkStore } from '@learnn/shared'
import {
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
  withChannels,
} from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { handleMention, routeFollowingMessage, type MentionPipelineDeps } from '../pipeline.js'
import { recordingLogger } from '../test-utils/index.js'

const signingKey = 'k'.repeat(32)
const link = { signingKey, consoleUrl: 'https://console.example', ttlMs: 600_000 }

function setup(over: { link?: undefined; identityLinks?: Partial<IdentityLinkStore> } = {}) {
  const { collaboration } = openSqliteStorage().ports
  const publisher = new FakeConversationPublisher()
  const { logger, ...logs } = recordingLogger()
  const base = makeTestConfig({ link, ...('link' in over && { link: over.link }) })
  const deps = {
    ...withChannels({
      ...base,
      channels: [...base.channels, { channelId: '-1001', allowlist: [], admins: [] }],
    }),
    allowlist: { isAllowed: async (_: string, id: string) => id !== 'U_OUT' },
    inputs: collaboration.inputs,
    identityLinks: over.identityLinks ?? collaboration.identityLinks,
    anthropic: {
      complete: async () => {
        throw new Error('the model must not see a command')
      },
    },
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger,
  } as unknown as MentionPipelineDeps
  const say = async (message: Parameters<typeof makeChannelMessage>[0] = {}) => {
    await handleMention(deps, makeChannelMessage({ text: 'tune', threadTs: '1.0', ...message }))
    return publisher.replies.map(r => ({ ...r, text: plainText(r.text) }))
  }
  return { say, logs, deps, inputs: collaboration.inputs }
}

describe('`tune` in a thread (AC1)', () => {
  it.each([
    ['Slack', { teamId: 'T1', channelId: 'C_FOO_TAG', userId: 'U_HUMAN' }],
    ['a Telegram chat-only group', { teamId: 'telegram', channelId: '-1001', userId: '42' }],
  ])('answers an allowed member on %s with their link, never logged', async (_, from) => {
    const { say, logs, inputs } = setup()
    const [reply, ...more] = await say(from)
    expect(more).toEqual([])
    expect(reply).toMatchObject({ channelId: from.channelId, threadTs: '1.0' })
    const token = /https:\/\/console\.example\/tune#([\w.-]+)/.exec(reply?.text ?? '')?.[1] ?? ''
    expect(verifyLinkToken(signingKey, token, Date.now(), 'tune')).toMatchObject({
      claims: { ...from, threadTs: '1.0' },
    })
    expect(reply?.text).toMatch(/10 minutes/)
    expect(await inputs.count()).toBe(0)
    expect(JSON.stringify(logs)).not.toContain('ftl1.')
  })

  it.each(['tune', ' Tune '])(
    'routes an unmentioned %j in a followed thread as a command',
    async text => {
      const { deps } = setup()
      const inputs = { hasAddressed: async () => false, isFollowing: async () => true }
      const routing = { ...deps, inputs, followHours: 24 } as unknown as Parameters<
        typeof routeFollowingMessage
      >[0]
      const reply = (text: string) =>
        routeFollowingMessage(
          routing,
          makeChannelMessage({ text, threadTs: '1.0', addressed: false }),
        )
      expect(await reply(text)).toEqual({ kind: 'normal', authorized: true })
      expect(await reply('tune the queries')).toEqual({ kind: 'passive' })
    },
  )

  it('is never model input', () => {
    expect(isModelInput('tune')).toBe(false)
    expect(isModelInput('tune the queries')).toBe(true)
  })

  it('refuses a member who is not allowed and stays silent in an unknown channel', async () => {
    expect((await setup().say({ userId: 'U_OUT' })).map(r => r.text)).toEqual([
      plainText(presentUnauthorized()),
    ])
    expect(await setup().say({ channelId: 'C_UNKNOWN' })).toEqual([])
  })

  it('says so when links are not configured', async () => {
    const [reply] = await setup({ link: undefined }).say()
    expect(reply?.text).toMatch(/not configured/i)
    expect(reply?.text).not.toContain('ftl1.')
  })

  it('reports a store failure and issues no link', async () => {
    const findByChatUser = () => Promise.reject(new Error('store down'))
    const replies = await setup({ identityLinks: { findByChatUser } }).say()
    expect(replies.map(r => r.text)).toEqual([presentError('foo-tag')])
  })
})
