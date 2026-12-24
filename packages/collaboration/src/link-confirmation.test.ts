import { describe, expect, it } from 'vitest'
import type { IdentityLinkStore } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { issueLink } from './link-command.js'
import {
  completeLink,
  LINK_ACTION,
  LINK_CANCEL,
  LINK_CONFIRM,
  linkQuestion,
  previewLink,
  requestLinkConfirmation,
  type LinkConfirmation,
} from './link-confirmation.js'

const START = 1_000
const TTL = 600_000
const config = { signingKey: 'k'.repeat(32), consoleUrl: 'https://console.example', ttlMs: TTL }
const user = { teamId: 'T1', userId: 'U1' }
const thread = { channelId: 'C1', threadTs: '1.0' }
const ada = { id: 'g-1', email: 'ada@example.com' }
const bob = { id: 'g-2', email: 'bob@example.com' }
const invalid = { status: 'refused', reason: 'invalid' }
const conflict = { status: 'refused', reason: 'already-linked' }

async function setup() {
  const { identityLinks: store, questions } = openSqliteStorage().ports.collaboration
  const clock = { now: START }
  const sent: LinkConfirmation[] = []
  const now = () => clock.now
  const deps = { store, config, now, handOff: async (c: LinkConfirmation) => void sent.push(c) }
  const issued = await issueLink({ store, config, now }, { ...user, ...thread })
  const token = issued.kind === 'issued' ? (issued.url.split('#')[1] ?? '') : ''
  /** The question as the store gives it back once its owner answered. */
  const answered = async (option: string) => {
    const [confirmation] = sent
    if (!confirmation) throw new Error('nothing handed off')
    const { id } = await questions.raise(linkQuestion(confirmation))
    return { ...(await questions.find(id))!, chosenOption: option }
  }
  const linked = async () => (await store.findByChatUser(user)).account
  return { store, clock, sent, deps, token, answered, linked }
}

describe('on the console page (AC2, AC3)', () => {
  it('names the chat user first, then hands the confirmation to the thread, once', async () => {
    const { deps, token, sent, clock, linked } = await setup()
    clock.now = START + 60_000
    expect(await previewLink(deps, token, ada)).toMatchObject({ status: 'confirm', user })
    expect(sent).toEqual([])
    const results = await Promise.all(
      [1, 2, 3].map(() => requestLinkConfirmation(deps, token, ada)),
    )
    expect(results.filter(r => r.status === 'sent')).toHaveLength(1)
    expect(results.filter(r => r.status === 'refused')).toEqual([invalid, invalid])
    expect(sent).toEqual([
      {
        ...user,
        ...thread,
        tokenId: expect.any(String),
        email: ada.email,
        expiresAt: clock.now + TTL,
      },
    ])
    expect(await linked()).toBeUndefined()
  })

  it.each([
    ['tampered', (token: string) => `${token}x`, START],
    ['expired', (token: string) => token, START + TTL],
  ])('refuses a %s link and hands nothing off', async (_, change, now) => {
    const { deps, token, sent, clock } = await setup()
    clock.now = now
    expect(await previewLink(deps, change(token), ada)).toEqual(invalid)
    expect(await requestLinkConfirmation(deps, change(token), ada)).toEqual(invalid)
    expect(sent).toEqual([])
  })

  it('resolves an existing link without asking again (AC4)', async () => {
    const { deps, token, sent, store } = await setup()
    await store.link({ user, generation: 0, account: ada })
    expect(await previewLink(deps, token, ada)).toMatchObject({ status: 'linked', user })
    expect(await requestLinkConfirmation(deps, token, ada)).toMatchObject({
      status: 'linked',
      user,
    })
    expect(sent).toEqual([])
  })

  it.each([
    ['the chat user has another account', { user, account: bob }],
    ['the account has another chat user', { user: { teamId: 'T1', userId: 'U2' }, account: ada }],
  ])('refuses when %s', async (_, existing) => {
    const { deps, token, sent, store } = await setup()
    await store.link({ ...existing, generation: 0 })
    expect(await previewLink(deps, token, ada)).toEqual(conflict)
    expect(await requestLinkConfirmation(deps, token, ada)).toEqual(conflict)
    expect(sent).toEqual([])
  })

  it('links nothing when the handoff or the store fails', async () => {
    const { deps, token, linked } = await setup()
    const fail = async () => {
      throw new Error('down')
    }
    await expect(requestLinkConfirmation({ ...deps, handOff: fail }, token, ada)).rejects.toThrow()
    expect(await linked()).toBeUndefined()
  })
})

describe('in the thread (AC2, AC3)', () => {
  const ready = async () => {
    const s = await setup()
    await requestLinkConfirmation(s.deps, s.token, ada)
    return s
  }

  it('asks only the chat user of the link, naming the account, until the redemption expires', async () => {
    const { sent } = await ready()
    expect(linkQuestion(sent[0]!)).toMatchObject({
      ...thread,
      teamId: 'T1',
      requesterId: 'U1',
      action: LINK_ACTION,
      options: [LINK_CONFIRM, LINK_CANCEL],
      prompt: expect.stringContaining(ada.email),
      expiresAt: START + TTL,
    })
  })

  it('links on Confirm, once', async () => {
    const { store, answered, linked, clock } = await ready()
    const question = await answered(LINK_CONFIRM)
    expect(await completeLink(store, question, clock.now)).toContain(ada.email)
    expect(await linked()).toEqual(ada)
    expect(await completeLink(store, question, clock.now)).toMatch(/`link`/)
  })

  it.each([
    ['cancelled', LINK_CANCEL, START, undefined],
    ['expired', LINK_CONFIRM, START + TTL, undefined],
    [
      'overtaken by a link of that account',
      LINK_CONFIRM,
      START,
      { user: { teamId: 'T1', userId: 'U2' }, generation: 0, account: ada },
    ],
  ])('links nothing when %s, and says how to start again', async (_, option, now, other) => {
    const { store, answered, linked } = await ready()
    const question = await answered(option)
    if (other) await store.link(other)
    expect(await completeLink(store, question, now)).toMatch(/`link`/)
    expect(await linked()).toBeUndefined()
  })

  it('surfaces a store failure to its caller', async () => {
    const { store, answered } = await ready()
    const broken: Pick<IdentityLinkStore, 'takeRedeemed' | 'link'> = {
      takeRedeemed: (id, now) => store.takeRedeemed(id, now),
      link: async () => {
        throw new Error('down')
      },
    }
    await expect(completeLink(broken, await answered(LINK_CONFIRM), START)).rejects.toThrow('down')
  })
})
