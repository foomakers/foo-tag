import { describe, expect, it } from 'vitest'
import { BOT_SCOPES } from '../manifest.js'
import { checkSlackToken, isSigningSecret } from '../token-check.js'

const TOKEN = 'xoxb-sentinel'
const bot = { ok: true, user: 'footag', user_id: 'UBOT', bot_id: 'B1', team: 'Acme', team_id: 'T1' }

const answering =
  (body: unknown, { status = 200, scopes }: { status?: number; scopes?: string } = {}) =>
  async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: scopes === undefined ? {} : { 'x-oauth-scopes': scopes },
    })

const all = { scopes: BOT_SCOPES.join(',') }

describe('bot token check (AC3)', () => {
  it('accepts a bot token with every scope and reads the bot identity', async () => {
    const calls: [string, RequestInit | undefined][] = []
    const verdict = await checkSlackToken(TOKEN, async (url, init) => {
      calls.push([String(url), init])
      return answering(bot, all)()
    })
    expect(verdict).toEqual({
      status: 'accepted',
      botUserId: 'UBOT',
      botName: 'footag',
      scopesVerified: true,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.[0]).toBe('https://slack.com/api/auth.test')
    expect(new Headers(calls[0]?.[1]?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`)
  })

  it('ignores extra scopes and blanks in the scope list', async () => {
    const scopes = ['users:read', ...BOT_SCOPES].join(', ')
    expect(await checkSlackToken(TOKEN, answering(bot, { scopes }))).toMatchObject({
      status: 'accepted',
      scopesVerified: true,
    })
  })

  it('names the missing scopes', async () => {
    const scopes = BOT_SCOPES.filter(s => s !== 'files:write' && s !== 'reactions:write').join(',')
    expect(await checkSlackToken(TOKEN, answering(bot, { scopes }))).toEqual({
      status: 'missing-scope',
      scopes: ['reactions:write', 'files:write'],
    })
  })

  it('accepts without the scope list, and says the scopes were not verified', async () => {
    expect(await checkSlackToken(TOKEN, answering(bot))).toMatchObject({
      status: 'accepted',
      scopesVerified: false,
    })
  })

  it.each(['invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired'])(
    'refuses a token Slack answers with %s',
    async error => {
      expect(await checkSlackToken(TOKEN, answering({ ok: false, error }))).toEqual({
        status: 'refused',
      })
    },
  )

  it('refuses a token that is not a bot', async () => {
    const person = { ...bot, bot_id: undefined }
    expect(await checkSlackToken(TOKEN, answering(person, all))).toEqual({ status: 'refused' })
  })

  it.each([
    ['a rate limit', answering({ ok: false, error: 'ratelimited' }, { status: 429 })],
    ['a Slack failure', answering({ ok: false, error: 'internal_error' })],
    ['an HTTP failure', answering({}, { status: 503 })],
    ['a body that is not JSON', async () => new Response('<html>')],
    [
      'a network failure',
      async () => {
        throw new Error(`cannot send ${TOKEN}`)
      },
    ],
  ])('answers unreachable, never throwing, on %s', async (_, fetcher) => {
    expect(await checkSlackToken(TOKEN, fetcher)).toEqual({ status: 'unreachable' })
  })
})

describe('signing secret format (AC3)', () => {
  it.each([
    ['0123456789abcdef0123456789abcdef', true],
    ['0123456789abcdef0123456789abcde', false],
    ['0123456789ABCDEF0123456789ABCDEF', false],
    ['xoxb-0123456789abcdef0123456789a', false],
    ['', false],
  ])('%j: %s', (value, valid) => {
    expect(isSigningSecret(value)).toBe(valid)
  })
})
