import { describe, expect, it } from 'vitest'
import { issueLink, openSession } from '@learnn/collaboration'
import type { LinkConfig, Logger } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { createConsoleApi, type ConsoleDeps } from '../console.js'
import type { QueueEnvelope } from '../queue.js'

const URL_ = 'https://console.example'
const START = 1_800_000_000_000
const TTL = 600_000
const link: LinkConfig = { signingKey: 'k'.repeat(32), consoleUrl: URL_, ttlMs: TTL }
const ada = { id: 'g-1', email: 'ada@example.com' }
const invalid = [400, { error: 'invalid_link' }]
const conflict = [409, { error: 'already_linked' }]
const PREVIEW = '/api/link/preview'
const CONFIRM = '/api/link/confirm'

const slack = { teamId: 'T1', userId: 'U1', channelId: 'C1', threadTs: '1.0' }
const telegram = { teamId: 'telegram', userId: '42', channelId: '-1001', threadTs: '7' }

async function setup(over: Partial<ConsoleDeps> = {}, who = slack) {
  const { consoleIdentity, identityLinks } = openSqliteStorage().ports.collaboration
  const clock = { now: START }
  const now = () => clock.now
  const sent: QueueEnvelope[] = []
  const logs: unknown[] = []
  const log = (...args: unknown[]) => void logs.push(args)
  await consoleIdentity.recordUser({ ...ada, name: 'Ada' })
  const session = await openSession(consoleIdentity, ada.id, { now: START, sessionHours: 8 })
  const api = createConsoleApi({
    config: {
      googleClientId: 'client-1',
      googleClientSecret: 'secret-1',
      companyDomain: 'example.com',
      url: URL_,
      sessionHours: 8,
    },
    store: consoleIdentity,
    google: { exchangeCode: () => Promise.reject(new Error('unused')) },
    now,
    logger: { info: log, warn: log, error: log, debug: log } as unknown as Logger,
    links: identityLinks,
    link,
    queue: { send: async envelope => void sent.push(envelope) },
    ...over,
  })
  const issued = await issueLink({ store: identityLinks, config: link, now }, who)
  const token = issued.kind === 'issued' ? (issued.url.split('#')[1] ?? '') : ''
  const post = async (
    path: string,
    body: string | undefined = JSON.stringify({ token }),
    { cookie = true, origin = URL_, isBase64Encoded = false } = {},
  ) => {
    const res = await api({
      rawPath: path,
      rawQueryString: '',
      headers: { origin },
      ...(cookie && { cookies: [`__Host-footag_session=${session.token}`] }),
      requestContext: { http: { method: 'POST' } },
      body,
      isBase64Encoded,
    })
    return [res.statusCode, JSON.parse(res.body ?? 'null')]
  }
  return { identityLinks, clock, sent, logs, token, post }
}

describe('console API: account link (AC2, AC3)', () => {
  it.each([
    ['Slack', slack],
    ['Telegram', telegram],
  ])(
    'names the %s user, then queues one confirmation in their conversation',
    async (platform, who) => {
      const { post, sent, identityLinks } = await setup({}, who)
      const user = { id: who.userId, platform }
      expect(await post(PREVIEW)).toEqual([200, { status: 'confirm', user }])
      expect(sent).toEqual([])
      expect(await post(CONFIRM)).toEqual([200, { status: 'sent', user }])
      expect(sent).toHaveLength(1)
      const [{ message, groupId, deduplicationId } = {} as QueueEnvelope] = sent
      expect(groupId).toBe(`${who.teamId}:${who.channelId}:${who.threadTs}`)
      expect(message).toEqual({
        kind: 'link-confirmation',
        confirmation: {
          ...who,
          tokenId: expect.any(String),
          email: ada.email,
          expiresAt: START + TTL,
        },
      })
      expect(deduplicationId).toContain(
        message?.kind === 'link-confirmation' ? message.confirmation.tokenId : 'none',
      )
      const { teamId, userId } = who
      expect((await identityLinks.findByChatUser({ teamId, userId })).account).toBeUndefined()
    },
  )

  it('takes the account from the session, never from the request', async () => {
    const { post, sent, token } = await setup()
    await post(CONFIRM, JSON.stringify({ token, email: 'eve@example.com', account: { id: 'g-9' } }))
    expect(JSON.stringify(sent)).toContain(ada.email)
    expect(JSON.stringify(sent)).not.toMatch(/eve|g-9/)
  })

  it('reads a base64 body', async () => {
    const { post, token } = await setup()
    const body = Buffer.from(JSON.stringify({ token })).toString('base64')
    expect((await post(PREVIEW, body, { isBase64Encoded: true }))[0]).toBe(200)
  })

  it.each([PREVIEW, CONFIRM])(
    'answers 401 without a session and 403 to a foreign origin: %s',
    async path => {
      const { post, sent } = await setup()
      expect((await post(path, undefined, { cookie: false }))[0]).toBe(401)
      expect((await post(path, undefined, { origin: 'https://evil.example' }))[0]).toBe(403)
      expect(sent).toEqual([])
    },
  )

  it('refuses a tampered, expired or used link', async () => {
    const { post, sent, token, clock } = await setup()
    for (const path of [PREVIEW, CONFIRM])
      expect(await post(path, JSON.stringify({ token: `${token}x` }))).toEqual(invalid)
    expect((await post(CONFIRM))[0]).toBe(200)
    expect(await post(CONFIRM)).toEqual(invalid)
    clock.now = START + TTL
    for (const path of [PREVIEW, CONFIRM]) expect(await post(path)).toEqual(invalid)
    expect(sent).toHaveLength(1)
  })

  it.each(['', '{', 'null', '[]', '{}', '{"token":1}'])('refuses the body %j', async body => {
    const { post } = await setup()
    expect(await post(PREVIEW, body)).toEqual(invalid)
  })

  it('resolves an existing link and raises no confirmation (AC4)', async () => {
    const { post, sent, identityLinks } = await setup()
    await identityLinks.link({ user: { teamId: 'T1', userId: 'U1' }, generation: 0, account: ada })
    for (const path of [PREVIEW, CONFIRM])
      expect(await post(path)).toEqual([
        200,
        { status: 'linked', user: { id: 'U1', platform: 'Slack' } },
      ])
    expect(sent).toEqual([])
  })

  it('refuses when the account belongs to another chat user', async () => {
    const { post, sent, identityLinks } = await setup()
    await identityLinks.link({ user: { teamId: 'T1', userId: 'U2' }, generation: 0, account: ada })
    for (const path of [PREVIEW, CONFIRM]) expect(await post(path)).toEqual(conflict)
    expect(sent).toEqual([])
  })

  it('answers 503 without a signing key, or when the handoff fails, logging no token', async () => {
    const off = await setup({ link: undefined })
    expect((await off.post(PREVIEW))[0]).toBe(503)
    const down = { send: () => Promise.reject(new Error('queue down')) }
    const { post, logs, token } = await setup({ queue: down })
    expect((await post(CONFIRM))[0]).toBe(503)
    expect(JSON.stringify(logs)).toContain('queue down')
    expect(JSON.stringify(logs)).not.toContain(token)
  })
})
