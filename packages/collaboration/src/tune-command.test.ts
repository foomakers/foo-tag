import { describe, expect, it } from 'vitest'
import type { LinkConfig } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { issueLink } from './link-command.js'
import { verifyLinkToken } from './link-token.js'
import { isTuneCommand, issueTuneLink } from './tune-command.js'

const signingKey = 'k'.repeat(32)
const config: LinkConfig = { signingKey, consoleUrl: 'https://console.example', ttlMs: 600_000 }
const who = { teamId: 'T1', userId: 'U1', channelId: 'C1', threadTs: '1.0' }
const account = { id: 'g-1', email: 'ada@example.com' }
const tokenOf = (url = '') => url.split('#')[1] ?? ''

function setup() {
  const store = openSqliteStorage().ports.collaboration.identityLinks
  return { store, deps: { store, config, now: () => 1_000 } }
}

describe('isTuneCommand', () => {
  it.each(['tune', ' TUNE '])('reads %j', text => expect(isTuneCommand(text)).toBe(true))
  it.each(['tune it', 'tuned', 'the tune', ''])('ignores %j', text =>
    expect(isTuneCommand(text)).toBe(false),
  )
})

describe('issueTuneLink (AC1, AC4)', () => {
  it('issues a 10-minute link to the Tune page, bound to the thread and the user', async () => {
    const { store, deps } = setup()
    await store.link({ user: { teamId: 'T1', userId: 'U1' }, generation: 0, account })
    const url = await issueTuneLink(deps, who)
    expect(url).toMatch(/^https:\/\/console\.example\/tune#ftl1\./)
    expect(verifyLinkToken(signingKey, tokenOf(url), 1_000, 'tune')).toEqual({
      status: 'valid',
      claims: {
        ...who,
        purpose: 'tune',
        tokenId: expect.any(String),
        generation: 0,
        expiresAt: 601_000,
      },
    })
    expect(verifyLinkToken(signingKey, tokenOf(url), 601_000, 'tune')).toEqual({
      status: 'expired',
    })
  })

  it('issues nothing without a signing key', async () => {
    const { store } = setup()
    expect(await issueTuneLink({ store, config: undefined }, who)).toBeUndefined()
  })

  it('is no account link, and an account link is no Tune link', async () => {
    const { deps } = setup()
    const tune = tokenOf(await issueTuneLink(deps, who))
    const issued = await issueLink(deps, who)
    const link = tokenOf(issued.kind === 'issued' ? issued.url : '')
    expect(verifyLinkToken(signingKey, link, 1_000).status).toBe('valid')
    expect(verifyLinkToken(signingKey, tune, 1_000)).toEqual({ status: 'tampered' })
    expect(verifyLinkToken(signingKey, link, 1_000, 'tune')).toEqual({ status: 'tampered' })
  })
})
