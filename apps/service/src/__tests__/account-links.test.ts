import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  LINK_CANCEL,
  LINK_CONFIRM,
  linkQuestion,
  requestLinkConfirmation,
  UNLINK_CANCEL,
  UNLINK_CONFIRM,
} from '@learnn/collaboration'
import { plainText, type ChannelAnswer } from '@learnn/shared'
import {
  boundChannel,
  FakeConversationPublisher,
  FakeQuestionPublisher,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingLogger } from '@learnn/session/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'

const slackChannel = boundChannel(makeTestConfig()).channelId
const link = {
  signingKey: 'k'.repeat(32),
  consoleUrl: 'https://console.example',
  ttlMs: 600_000,
}
const ada = { id: 'g-1', email: 'ada@example.com' }

/** The composed core over fakes of both chat clients. */
async function start(teamId: string, channelId: string) {
  const { ports } = openSqliteStorage()
  const { identityLinks, allowlist } = ports.collaboration
  await allowlist.add(channelId, 'U1', 'allowlist')
  await allowlist.add(channelId, 'U_ADM', 'admin')
  const talk = new FakeConversationPublisher()
  const ask = new FakeQuestionPublisher()
  const publisher = {
    addReaction: talk.addReaction.bind(talk),
    publishInThread: talk.publishInThread.bind(talk),
    postQuestion: ask.postQuestion.bind(ask),
    resolveQuestion: ask.resolveQuestion.bind(ask),
    postEphemeral: ask.postEphemeral.bind(ask),
  }
  const chat = { publisher, progress: recordingProgress().progress }
  const core = await compose(
    makeTestConfig({ link, channels: [{ channelId, allowlist: [], admins: [] }] }),
    recordingLogger().logger,
    routeChat({ slack: chat, telegram: chat }),
    {
      storage: () => ({ ports, dataDir: '/tmp' }),
      recovery: false,
      runtime: () => ({
        skills: { runnable: [], errors: [] },
        executor: { run: async () => ({ status: 'failed', output: '', reason: 'open_failed' }) },
      }),
    },
  )
  const { questionActions } = core.hooks
  /** A click on the last question asked. */
  const click = async (
    userId: string,
    option: string,
    questionId = ask.posts.at(-1)!.questionId,
  ) => {
    const answer: ChannelAnswer = {
      teamId,
      channelId,
      userId,
      questionId,
      option,
      actionKey: `${userId}:${option}`,
      messageTs: 'q-1',
    }
    await questionActions.respond(answer, await questionActions.resolve(answer))
  }
  const user = { teamId, userId: 'U1' }
  const said = () => talk.replies.map(r => plainText(r.text))
  const linked = async () => (await identityLinks.findByChatUser(user)).account
  return { core, user, talk, ask, click, said, linked, allowlist, identityLinks }
}

/** With the question a console handoff raises in the thread. */
async function setup(teamId: string, channelId: string) {
  const started = await start(teamId, channelId)
  const { core, user, identityLinks } = started
  const expiresAt = Date.now() + 60_000
  await identityLinks.redeemToken(
    { tokenId: 't-1', user, generation: 0, account: ada, expiresAt },
    Date.now(),
  )
  const thread = { channelId, threadTs: '1.0' }
  await core.hooks.questionActions.raise(
    linkQuestion({ ...user, ...thread, tokenId: 't-1', email: ada.email, expiresAt }),
  )
  return started
}

describe.each([
  ['Slack', 'T1', slackChannel],
  ['Telegram', 'telegram', '-1001'],
])('account link confirmation on %s (AC2, AC3)', (_, teamId, channelId) => {
  it('links the chat user who confirms, and grants nothing', async () => {
    const { ask, click, said, linked, allowlist } = await setup(teamId, channelId)
    const grants = await allowlist.list(channelId)
    expect(ask.posts[0]).toMatchObject({ channelId, threadTs: '1.0' })
    await click('U1', LINK_CONFIRM)
    expect(await linked()).toEqual(ada)
    expect(said()).toEqual([expect.stringContaining(ada.email)])
    expect(await allowlist.list(channelId)).toEqual(grants)
  })

  it.each(['U2', 'U_ADM'])('refuses %s and leaves the question to its owner', async actor => {
    const { ask, click, linked } = await setup(teamId, channelId)
    await click(actor, LINK_CONFIRM)
    expect(await linked()).toBeUndefined()
    expect(ask.ephemerals).toMatchObject([{ userId: actor }])
    await click('U1', LINK_CONFIRM)
    expect(await linked()).toEqual(ada)
  })

  it('links nothing on Cancel', async () => {
    const { click, said, linked } = await setup(teamId, channelId)
    await click('U1', LINK_CANCEL)
    expect(await linked()).toBeUndefined()
    expect(said()).toEqual([expect.stringContaining('`link`')])
  })
})

it('links nothing when the store fails, and says to request a new link', async () => {
  const { click, said, linked, identityLinks } = await setup('T1', slackChannel)
  identityLinks.link = async () => {
    throw new Error('down')
  }
  await click('U1', LINK_CONFIRM)
  expect(await linked()).toBeUndefined()
  expect(said()).toEqual([expect.stringContaining('`link`')])
})

it('keeps the link when the thread cannot be told', async () => {
  const { click, linked, talk } = await setup('T1', slackChannel)
  talk.nextError = new Error('chat down')
  await click('U1', LINK_CONFIRM)
  expect(await linked()).toEqual(ada)
})

describe.each([
  ['Slack', 'T1', slackChannel],
  ['Telegram', 'telegram', '-1001'],
])('unlink and relink on %s (AC5)', (_, teamId, channelId) => {
  const bob = { id: 'g-2', email: 'bob@example.com' }

  async function open() {
    const s = await start(teamId, channelId)
    let events = 0
    /** One message of the chat user; gives back what the bot answered. */
    const say = async (text: string) => {
      const before = s.talk.replies.length
      const n = ++events
      const message = { teamId, channelId, userId: 'U1', eventId: `E${n}`, ts: `2.${n}`, text }
      await s.core.dispatch({ ...message, threadTs: '1.0', addressed: true }, async () => {})
      return s.said().slice(before).join('\n')
    }
    /** `link`, the console page confirmed as `account`, up to the question in the thread. */
    const request = async (account: typeof ada) => {
      const token = /#([\w.-]+)/.exec(await say('link'))?.[1] ?? ''
      return confirmOnPage(token, account)
    }
    const confirmOnPage = (token: string, account: typeof ada) =>
      requestLinkConfirmation(
        {
          store: s.identityLinks,
          config: link,
          now: Date.now,
          handOff: async c => void (await s.core.hooks.questionActions.raise(linkQuestion(c))),
        },
        token,
        account,
      )
    const asked = () => s.ask.posts.at(-1)
    return { ...s, say, request, confirmOnPage, asked }
  }
  const linkedTo = async (account: typeof ada) => {
    const s = await open()
    await s.request(account)
    await s.click('U1', LINK_CONFIRM)
    expect(await s.linked()).toEqual(account)
    return s
  }

  it('unlinks when the requester confirms, then links another account from scratch', async () => {
    const s = await linkedTo(ada)
    const grants = await s.allowlist.list(channelId)
    await s.say('unlink')
    expect(s.asked()).toMatchObject({ threadTs: '1.0', options: [UNLINK_CONFIRM, UNLINK_CANCEL] })
    expect(s.asked()?.prompt).toContain(ada.email)
    expect(await s.linked()).toEqual(ada)
    await s.click('U1', UNLINK_CONFIRM)
    expect(await s.linked()).toBeUndefined()
    expect(s.said().at(-1)).toMatch(/`link`/)

    expect(await s.request(bob)).toMatchObject({ status: 'sent' })
    expect(await s.linked()).toBeUndefined()
    await s.click('U1', LINK_CONFIRM)
    expect(await s.linked()).toEqual(bob)
    expect(await s.allowlist.list(channelId)).toEqual(grants)
  })

  it.each(['U2', 'U_ADM'])('refuses a confirmation by %s', async actor => {
    const s = await linkedTo(ada)
    await s.say('unlink')
    await s.click(actor, UNLINK_CONFIRM)
    expect(await s.linked()).toEqual(ada)
    expect(s.ask.ephemerals).toMatchObject([{ userId: actor }])
  })

  it('keeps the link on Cancel, on expiry and on a store failure', async () => {
    const realNow = Date.now
    let skew = 0
    // Before the core starts: its stores keep the clock they are built with.
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew)
    onTestFinished(() => clock.mockRestore())
    const s = await linkedTo(ada)
    await s.say('unlink')
    await s.click('U1', UNLINK_CANCEL)
    expect(await s.linked()).toEqual(ada)

    await s.say('unlink')
    skew = 600_001
    await s.click('U1', UNLINK_CONFIRM)
    expect(await s.linked()).toEqual(ada)
    expect(s.ask.ephemerals.at(-1)?.text).toMatch(/expired.*`unlink`/)
    skew = 0

    await s.say('unlink')
    const { unlink } = s.identityLinks
    s.identityLinks.unlink = async () => {
      throw new Error('down')
    }
    await s.click('U1', UNLINK_CONFIRM)
    s.identityLinks.unlink = unlink
    expect(await s.linked()).toEqual(ada)
    expect(s.said().at(-1)).toMatch(/`unlink`/)
  })

  it('voids links and confirmations started before the unlink', async () => {
    const s = await open()
    const early = /#([\w.-]+)/.exec(await s.say('link'))?.[1] ?? ''
    await s.request(ada)
    const pending = s.asked()!.questionId
    await s.request(ada)
    await s.click('U1', LINK_CONFIRM)
    await s.say('unlink')
    const first = s.asked()!.questionId
    await s.say('unlink')
    await s.click('U1', UNLINK_CONFIRM)

    expect(await s.confirmOnPage(early, ada)).toMatchObject({ status: 'refused' })
    await s.click('U1', LINK_CONFIRM, pending)
    expect(await s.linked()).toBeUndefined()

    await s.request(bob)
    await s.click('U1', LINK_CONFIRM)
    await s.click('U1', UNLINK_CONFIRM, first)
    expect(await s.linked()).toEqual(bob)
  })

  it('asks nothing when there is no link', async () => {
    const s = await open()
    expect(await s.say('unlink')).toMatch(/`link`/)
    expect(s.ask.posts).toEqual([])
  })
})
