import { describe, expect, it } from 'vitest'
import type { LinkConfig } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { issueLink, parseAccountCommand } from './link-command.js'
import { verifyLinkToken } from './link-token.js'

const signingKey = 'k'.repeat(32)
const config: LinkConfig = { signingKey, consoleUrl: 'https://console.example', ttlMs: 600_000 }
const who = { teamId: 'T1', userId: 'U1', channelId: 'C1', threadTs: '1.0' }
const account = { id: 'g-1', email: 'ada@example.com' }
const setup = () => {
  const store = openSqliteStorage().ports.collaboration.identityLinks
  return { store, deps: { store, config, now: () => 1_000 } }
}

describe('parseAccountCommand', () => {
  it.each(['link', ' LINK '])('reads %j', text => {
    expect(parseAccountCommand(text)).toBe('link')
  })
  it.each(['unlink', ' Unlink '])('reads %j', text => {
    expect(parseAccountCommand(text)).toBe('unlink')
  })
  it.each(['unlink me', 'link me', 'the link', 'links', '//link', ''])('ignores %j', text => {
    expect(parseAccountCommand(text)).toBeNull()
  })
})

describe('issueLink (AC1, AC4)', () => {
  it('issues a 10-minute link bound to the chat user and thread, a new one each time', async () => {
    const { deps } = setup()
    const tokens = await Promise.all(
      [1, 2].map(async () => {
        const issued = await issueLink(deps, who)
        if (issued.kind !== 'issued') throw new Error(issued.kind)
        const [page, token = ''] = issued.url.split('#')
        expect(page).toBe('https://console.example/link')
        return verifyLinkToken(signingKey, token, 1_000)
      }),
    )
    const [first, second] = tokens.map(t => (t.status === 'valid' ? t.claims : undefined))
    expect(first).toEqual({
      ...who,
      tokenId: expect.any(String),
      generation: 0,
      expiresAt: 601_000,
    })
    expect(first?.tokenId).not.toBe(second?.tokenId)
  })

  it('resolves an existing link instead, even once linking is disabled', async () => {
    const { store, deps } = setup()
    await store.link({ user: { teamId: 'T1', userId: 'U1' }, generation: 0, account })
    expect(await issueLink(deps, who)).toEqual({ kind: 'linked', account })
    expect(await issueLink({ store, config: undefined }, who)).toEqual({ kind: 'linked', account })
  })

  it('issues nothing without a signing key', async () => {
    const { store } = setup()
    expect(await issueLink({ store, config: undefined }, who)).toEqual({ kind: 'disabled' })
  })
})
