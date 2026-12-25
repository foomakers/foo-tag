import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  presentAlreadyActedOn,
  presentAttachmentsIgnored,
  presentInputQueued,
} from '@learnn/collaboration'
import { loadConfig, type ThreadReply } from '@learnn/shared'
import { FakeConversationPublisher, makeChannelMessage } from '@learnn/shared/test-utils'
import { type SlackTransportDeps } from '@learnn/slack'
import { openDb, SqliteInputStore, SqlitePendingInputs } from '@learnn/storage-sqlite'

let publisher = new FakeConversationPublisher()
let slack: SlackTransportDeps

// main starts Socket Mode on import. Replace Slack boot to drive its real callbacks offline.
vi.mock('@learnn/slack', async importOriginal => ({
  ...(await importOriginal<typeof import('@learnn/slack')>()),
  createSlackApp(deps: SlackTransportDeps) {
    slack = deps
    return { app: { start: async () => undefined }, publisher }
  },
}))

// The repository declares no tracker: its reads go to GitHub without a question.
vi.mock('@learnn/execution', async importOriginal => ({
  ...(await importOriginal<typeof import('@learnn/execution')>()),
  checkoutSkills: async () => ({
    commit: 'a'.repeat(40),
    skills: { runnable: [], errors: [] },
    githubTracker: false,
    adoption: '',
  }),
}))

const root = makeChannelMessage({ text: 'issue #1', userId: 'UHUMAN' })
const reply = makeChannelMessage({
  eventId: 'Ev2',
  userId: 'UTWO',
  threadTs: root.ts,
  ts: '1700000000.000200',
  text: 'issue #2',
})
const later = { ...reply, eventId: 'Ev3', ts: '1700000000.000300', text: 'issue #3' }

async function startRun(dbPath = ':memory:', followHours?: string) {
  vi.useFakeTimers()
  vi.resetModules()
  const env = {
    SLACK_BOT_TOKEN: 'x',
    SLACK_APP_TOKEN: 'x',
    SLACK_SIGNING_SECRET: 'x',
    SLACK_BOT_USER_ID: 'U_BOT',
    SLACK_BOT_NAME: 'Learnn',
    ANTHROPIC_API_KEY: 'x',
    ANTHROPIC_MODEL: 'm',
    FOO_TAG_CHANNEL_ID: root.channelId,
    FOO_TAG_REPO: 'o/r',
    FOO_TAG_ALLOWLIST: 'UHUMAN,UTWO,UTHREE',
    DB_PATH: dbPath,
    ...(followHours !== undefined && { SLACK_THREAD_FOLLOW_HOURS: followHours }),
  }
  // An invalid override prevents boot from registering a dispatch.
  if (followHours !== undefined) loadConfig(env)
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const requests: number[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    const number = Number(url.split('/').at(-1))
    requests.push(number)
    if (number === 1) {
      started.resolve()
      await release.promise
    }
    return Response.json({ number, title: 'Bug', state: 'open', html_url: url, labels: [] })
  })
  await import('../main.js')
  await vi.advanceTimersByTimeAsync(0)
  const run = slack.process(root)
  await started.promise
  return { requests, release: release.resolve, run }
}

afterEach(() => {
  publisher = new FakeConversationPublisher()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function commandDuringRun() {
  const posting = Promise.withResolvers<void>()
  const notice = Promise.withResolvers<void>()
  let held = false
  class Publisher extends FakeConversationPublisher {
    override async publishInThread(post: ThreadReply) {
      await super.publishInThread(post)
      if (post.text === presentAttachmentsIgnored() && !held) {
        held = true
        posting.resolve()
        await notice.promise
      }
    }
  }
  publisher = new Publisher()
  const active = await startRun()
  const command = slack.process({ ...reply, text: 'status', hasAttachments: true })
  await posting.promise
  return { ...active, command, notice }
}

const editCommand = () =>
  slack.processChange!({ ...reply, kind: 'edited', eventId: 'edit', messageTs: reply.ts })

it('retries an edited command after its attachment notice fails during an active run', async () => {
  const { requests, release, run, command, notice } = await commandDuringRun()
  await editCommand()
  notice.reject(new Error('notice failed'))
  await expect(command).rejects.toThrow('notice failed')
  release()
  await run
  await slack.process(later)
  expect(requests).toEqual([1, 2, 3])
})

it.each([true, false])(
  'posts one notice per attached mention when a command resumes the queue (later attachment %s)',
  async hasAttachments => {
    const { requests, release, run, command, notice } = await commandDuringRun()
    await editCommand()
    release()
    await run
    const next = { ...later, userId: 'UTHREE', hasAttachments }
    await slack.process(next)
    expect.soft(requests).toEqual([1])
    notice.resolve()
    await command
    await slack.process(next)
    expect(requests).toEqual([1, 2, 3])
    expect(publisher.replies.filter(r => r.text === presentAttachmentsIgnored())).toHaveLength(
      hasAttachments ? 2 : 1,
    )
  },
)

it('does not repeat an attachment notice already sent during the active run', async () => {
  const { requests, release, run } = await startRun()
  await slack.process({ ...later, hasAttachments: true })
  const notices = () => publisher.replies.filter(r => r.text === presentAttachmentsIgnored())
  expect(notices()).toHaveLength(1)
  release()
  await run
  expect(requests).toEqual([1, 3])
  expect(notices()).toHaveLength(1)
})

it.each(['notice', 'run'])(
  'keeps the edited command ahead of a later reply when the %s finishes first',
  async first => {
    const { requests, release, run, command, notice } = await commandDuringRun()
    await editCommand()
    await slack.process(later)
    if (first === 'run') {
      release()
      await run
    }
    expect.soft(requests).toEqual([1])
    notice.resolve()
    await command
    release()
    await run
    expect(requests).toEqual([1, 2, 3])
    expect(publisher.replies.filter(r => r.text === presentInputQueued())).toHaveLength(1)
  },
)

it('drains later replies when a delayed command stays a command', async () => {
  const { requests, release, run, command, notice } = await commandDuringRun()
  await slack.process(later)
  release()
  await run
  notice.resolve()
  await command
  expect(requests).toEqual([1, 3])
  expect(publisher.replies.filter(r => r.text.includes('Conversation status'))).toHaveLength(1)
})

it('recovers a lease interrupted before dispatch on service restart', async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), 'thread-recovery-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'service.db')
  const db = openDb(path)
  const inputs = new SqliteInputStore(db)
  const origin = await inputs.register({ ...reply, threadTs: root.ts, messageTs: reply.ts })
  if (!origin.isNew) throw new Error('expected a new input')
  await new SqlitePendingInputs(db).append('old-job', reply.text, origin)
  expect(await inputs.lease(reply)).toBe(true)
  db.close()

  const { requests, release, run } = await startRun(path)
  release()
  await run
  expect(requests).toEqual([2, 1])
})

it('tells Slack which workspace, channel and thread have an active run', async () => {
  const { release, run } = await startRun()
  const plain = { ...reply, addressed: false }
  const active = await Promise.all(
    [
      plain,
      { ...plain, teamId: 'T2' },
      { ...plain, channelId: 'C_OTHER' },
      { ...plain, threadTs: '1700000000.000010' },
    ].map(event => slack.isActiveThread?.(event)),
  )
  release()
  await run
  expect(active).toEqual([true, false, false, false])
  expect(await slack.isActiveThread?.(plain)).toBe(false)
})

it('restores author-specific routing after the run with SLACK_THREAD_FOLLOW_HOURS=off', async () => {
  const { release, run, requests } = await startRun(':memory:', 'off')
  release()
  await run
  const plain = { ...reply, addressed: false, userId: root.userId, threadTs: root.ts }
  expect(await slack.isActiveThread?.(plain)).toBe(true)
  expect(await slack.isActiveThread?.({ ...plain, userId: 'UTHREE' })).toBe(false)
  await slack.process(plain)
  expect(requests).toEqual([1, 2])
})

it.each([
  { kind: 'edited', expected: [1, 3] },
  { kind: 'deleted', expected: [1] },
] as const)(
  'handles "$kind" while a human reply waits for the active request to finish',
  async ({ kind, expected }) => {
    const { requests, release, run } = await startRun()
    await slack.process(reply)
    await slack.processChange!({
      kind,
      teamId: reply.teamId,
      channelId: reply.channelId,
      threadTs: root.ts,
      userId: reply.userId,
      eventId: 'Ev3',
      messageTs: reply.ts,
      previousText: reply.text,
      ...(kind === 'edited' ? { text: 'issue #3' } : {}),
    })
    const active = [...requests]
    release()
    await run
    expect({ active, requests }).toEqual({ active: [1], requests: expected })
    expect(publisher.replies).toContainEqual({
      channelId: root.channelId,
      threadTs: root.ts,
      text: presentInputQueued(),
    })
  },
)

it.each(['edited', 'deleted'] as const)(
  'applies "%s" to a reply queued on an open sandbox job',
  async kind => {
    const dir = mkdtempSync(join(tmpdir(), 'thread-queued-'))
    const path = join(dir, 'service.db')
    const { release, run } = await startRun(path)
    const db = openDb(path)
    await new SqlitePendingInputs(db).append('queued-job', reply.text, {
      teamId: reply.teamId,
      channelId: reply.channelId,
      threadTs: root.ts,
      userId: reply.userId,
      messageTs: reply.ts,
    })
    await slack.processChange!({
      kind,
      teamId: reply.teamId,
      channelId: reply.channelId,
      threadTs: root.ts,
      userId: reply.userId,
      eventId: 'Ev3',
      messageTs: reply.ts,
      previousText: reply.text,
      ...(kind === 'edited' ? { text: 'issue #3' } : {}),
    })
    const rows = db.prepare('SELECT text FROM pending_inputs').all()
    expect(rows).toEqual(kind === 'edited' ? [{ text: 'issue #3' }] : [])
    expect(publisher.replies.map(r => r.text)).not.toContain(presentAlreadyActedOn())
    db.close()
    release()
    await run
    rmSync(dir, { recursive: true, force: true })
  },
)

it('ignores notes and unbound channels during the run', async () => {
  const { requests, release, run } = await startRun()
  await slack.process({ ...reply, text: '// issue #2' })
  await slack.process({ ...reply, eventId: 'Ev3', channelId: 'C_OTHER' })
  release()
  await run
  expect(requests).toEqual([1])
  expect(publisher.replies).toHaveLength(1)
})

it('sends no attachment notice for a pending notice whose message was edited into a note', async () => {
  const { requests, release, run } = await startRunWithFailingNotice()
  await slack.process({ ...reply, text: 'issue #2', hasAttachments: true }).catch(() => {})
  await slack.processChange!({
    ...reply,
    kind: 'edited',
    eventId: 'edit',
    messageTs: reply.ts,
    text: '// team only',
  })
  release()
  await run
  expect(requests).toEqual([1])
  expect(publisher.replies.filter(r => r.text === presentAttachmentsIgnored())).toHaveLength(0)
})

async function startRunWithFailingNotice() {
  let fail = true
  class Publisher extends FakeConversationPublisher {
    override async publishInThread(post: ThreadReply) {
      if (post.text === presentAttachmentsIgnored() && fail) {
        fail = false
        throw new Error('notice failed')
      }
      await super.publishInThread(post)
    }
  }
  publisher = new Publisher()
  return startRun()
}

it('keeps a rejected attachment notice for the retry', async () => {
  const { release, run } = await startRunWithFailingNotice()
  await slack.process({ ...reply, text: 'issue #2', hasAttachments: true }).catch(() => {})
  release()
  await run.catch(() => {})
  await slack.process(later)
  expect(publisher.replies.filter(r => r.text === presentAttachmentsIgnored())).toHaveLength(1)
})

it.each([{ teamId: 'T2' }, { threadTs: '1700000000.000010' }])(
  'allows another conversation to run independently (%o)',
  async other => {
    const { requests, release, run } = await startRun()
    await slack.process({ ...reply, ...other, text: 'issue #2' })
    const active = [...requests]
    release()
    await run
    expect(active).toEqual([1, 2])
  },
)
