import { describe, it, expect } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { testAdmission } from '../test-utils/test-admission.js'
import { createLogger } from '@learnn/shared'
import {
  SqliteInputStore,
  SqlitePendingInputs,
  ingestThreadMessage,
  presentInputQueued,
  type IngestDeps,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { loadSkills, type StartJobRequest } from '@learnn/execution'
import { InMemoryCloneSkillReader, InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import type { SlackMessageChange } from '@learnn/slack'
import { handleMention, handleMessageChange, type MentionPipelineDeps } from '../pipeline.js'
import { composeNextRunInput, ThreadRuns } from '../next-run-input.js'
import { SandboxSkillExecutor } from '../skills/dispatch.js'
import { scriptCoordinator } from '../test-utils/index.js'
import { openTestDb } from '@learnn/storage-sqlite'

const botUserId = makeTestConfig().slack.botUserId

const change = (o: Partial<SlackMessageChange>): SlackMessageChange => ({
  kind: 'edited',
  teamId: 'T1',
  channelId: 'C_LEARNN_TAG',
  eventId: 'Ev-change',
  userId: 'U1',
  messageTs: '10.000002',
  threadTs: '10.000001',
  text: '<@U_BOT> edited',
  ...o,
})

function setup() {
  const db = openTestDb()
  const pending = new SqlitePendingInputs(db)
  const publisher = new FakeSlackPublisher()
  const anthropic = scriptCoordinator({
    verdict: { verdict: 'answerable', confidence: 'high' },
    answer: 'ok',
  })
  const deps = {
    config: makeTestConfig(),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(db),
    pending,
    commandAllowlist: ['U1'],
    anthropic,
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
  } as MentionPipelineDeps
  const ingestDeps: IngestDeps = {
    pending,
    runs: { activeJobId: () => 'J1' },
    isAuthorized: () => true,
    publisher,
    botUserId,
  }
  const ingest = (ts: string, text: string, inputId?: number) =>
    ingestThreadMessage(ingestDeps, {
      ...(inputId !== undefined && { inputId }),
      teamId: 'T1',
      channelId: 'C_LEARNN_TAG',
      threadTs: '10.000001',
      userId: 'U1',
      text,
      ts,
    })
  const register = () =>
    deps.inputs.register({
      teamId: 'T1',
      channelId: 'C_LEARNN_TAG',
      eventId: 'E1',
      authorId: 'U1',
      threadTs: '10.000001',
      text: 'orig',
      eventTs: '10.000002',
    })
  const texts = () =>
    deps.inputs
      .readConversation({
        teamId: 'T1',
        channelId: 'C_LEARNN_TAG',
        threadTs: '10.000001',
        limit: 5,
      })
      .map(i => i.text)
  const delivery = () =>
    db
      .prepare<
        [string],
        Record<string, unknown>
      >('SELECT id, text, prior_text, consumed_at, revoked_at FROM inputs WHERE message_ts = ?')
      .get('10.000002')
  return { deps, pending, publisher, ingest, register, texts, delivery, anthropic, db }
}

async function runCommand(
  duringStart?: SlackMessageChange['kind'],
  replacement = '<@U_BOT> run refine: story 14',
) {
  const { deps, delivery, publisher } = setup()
  const text = '<@U_BOT> run refine: story 13'
  let atDelivery: ReturnType<typeof delivery>
  const sent: string[] = []
  const starts: string[] = []
  const stopped: string[] = []
  class Sandbox extends InMemoryFakeSandboxProvider {
    override async startJob(request: StartJobRequest) {
      expect(delivery()).toMatchObject({ consumed_at: null })
      starts.push(request.prompt)
      if (duringStart && starts.length === 1) {
        await handleMessageChange(deps, change({ kind: duringStart, text: replacement }))
      }
      return super.startJob(request)
    }
    override async stop(jobId: string) {
      if (delivery()) expect.soft(delivery()).toMatchObject({ consumed_at: null })
      stopped.push(jobId)
      await super.stop(jobId)
    }
    override async sendInput(jobId: string, input: string) {
      sent.push(input)
      atDelivery = delivery()
      await super.sendInput(jobId, input)
      if (duringStart === 'edited') await handleMessageChange(deps, change({ eventId: 'Ev-late' }))
      await this.complete(jobId)
    }
  }
  const reader = new InMemoryCloneSkillReader({
    '.agents/skills': {
      refine: '---\nname: refine\ndescription: refine a story\n---\nbody',
      revise: '---\nname: revise\ndescription: revise a story\n---\nbody',
    },
  })
  const sandbox = new Sandbox()
  deps.commands = {
    skills: await loadSkills(reader),
    admission: await testAdmission(deps.publisher, new SandboxSkillExecutor(sandbox)),
  }
  await handleMention(
    deps,
    makeMentionEvent({ ts: '10.000002', threadTs: '10.000001', userId: 'U1', text }),
  )
  expect(sandbox.startedChannels).toEqual(starts.map(() => 'C_LEARNN_TAG'))
  if (sent.length) {
    expect(atDelivery).toMatchObject({ consumed_at: expect.any(String) })
    expect(delivery()).toEqual(atDelivery)
  }
  return { replies: publisher.replies, atDelivery, text, sent, starts, stopped }
}

it('marks a leased command at sendInput and keeps the same marker through completion', async () => {
  const { replies, starts, sent } = await runCommand()
  expect(starts).toHaveLength(1)
  expect(sent).toEqual(['story 13'])
  expect(replies.at(-1)?.text).toContain('echo: story 13')
})
it('sends the argument edited during sandbox startup and only warns after sendInput', async () => {
  const { replies, atDelivery, text, sent, starts } = await runCommand('edited')
  expect(starts).toHaveLength(1)
  expect(sent).toEqual(['story 14'])
  expect
    .soft(replies)
    .toMatchObject([
      { threadTs: '10.000001', text: expect.stringMatching(/already acted on.*redo/) },
      { text: expect.stringContaining('echo: story 14') },
    ])
  expect(atDelivery).toMatchObject({ text: '<@U_BOT> run refine: story 14', prior_text: text })
})

it('stops the old sandbox and resolves a changed skill before consuming its new argument', async () => {
  const replacement = '<@U_BOT> run revise: story 15'
  const { starts, stopped, sent, replies, atDelivery } = await runCommand('edited', replacement)
  expect(stopped).toEqual(['fake-job-1'])
  expect(starts).toEqual([expect.stringContaining('"refine"'), expect.stringContaining('"revise"')])
  expect(sent).toEqual(['story 15'])
  expect(atDelivery).toMatchObject({ text: replacement })
  expect(replies.at(-1)?.text).toContain('echo: story 15')
})

it('checks availability again when the new skill is unknown', async () => {
  const { starts, sent, replies } = await runCommand('edited', 'run unknown: private')
  expect(starts).toHaveLength(1)
  expect(sent).toEqual([])
  expect(replies).toMatchObject([{ text: expect.stringContaining('unknown') }])
})

it('skips sendInput and the reply when the command is deleted during sandbox startup', async () => {
  const { sent, replies, stopped } = await runCommand('deleted')
  expect(stopped).toEqual(['fake-job-1'])
  expect(sent).toEqual([])
  expect(replies).toEqual([])
})

it('uses the edit made while the attachment notice is being published', async () => {
  const { deps, pending, anthropic, delivery, publisher } = setup()
  deps.runs = new ThreadRuns(pending)
  const event = makeMentionEvent({
    userId: 'U1',
    ts: '10.000002',
    threadTs: '10.000001',
    hasAttachments: true,
  })
  const run = handleMention(deps, event)
  expect(publisher.replies).toHaveLength(1)
  expect(delivery()).toMatchObject({ consumed_at: null })
  await handleMessageChange(deps, change({}))
  await run
  expect.soft(anthropic.prompts.at(-1)).toBe('edited')
  expect(delivery()).toMatchObject({ text: '<@U_BOT> edited', prior_text: event.text })
})

const commands = [
  { text: 'status', reply: 'Conversation status' },
  { text: '<@U_BOT> SKILLS', reply: 'No runnable skills' },
  { text: 'run refine: unique-arg', reply: "isn't available" },
]

it.each([
  ...['// humans only', '<@U_BOT> // private', 'stop', '<@U_BOT> RESUME'].map(text => ({
    text,
    reply: undefined,
  })),
  ...commands,
])(
  'keeps a queued edit to "$text" out of triage, answers and later context',
  async ({ text, reply }) => {
    const { deps, pending, anthropic, publisher } = setup()
    deps.runs = new ThreadRuns(pending)
    const threadTs = '10.000001'
    const run = handleMention(
      deps,
      makeMentionEvent({ eventId: 'root', ts: threadTs, text: 'first' }),
    )
    const queued = handleMention(
      deps,
      makeMentionEvent({ ts: '10.000002', threadTs, userId: 'U1', text: 'original' }),
    )
    await handleMessageChange(deps, change({ text }))
    await Promise.all([run, queued])
    if (reply) expect(publisher.replies.filter(r => r.text.includes(reply))).toHaveLength(1)
    await handleMention(
      deps,
      makeMentionEvent({ eventId: 'next', ts: '10.000003', threadTs, text: 'last' }),
    )
    expect(anthropic.prompts).toHaveLength(4)
    expect(anthropic.prompts.at(-1)).toContain('first')
    expect(anthropic.prompts.join('\n')).not.toContain(text.replace('<@U_BOT> ', ''))
    expect(anthropic.prompts.join('\n')).not.toContain('unique-arg')
    expect(deps.inputs.pendingCount('C_LEARNN_TAG', threadTs)).toBe(0)
  },
)

it('drains an edited reply once even when the first post fails', async () => {
  const { deps, pending, publisher, anthropic, delivery } = setup()
  const threadTs = '10.000001'
  deps.runs = new ThreadRuns(pending)
  let fail = true
  deps.publisher = {
    async publishInThread(reply) {
      if (fail && reply.text !== presentInputQueued()) {
        fail = false
        throw new Error('post failed')
      }
      await publisher.publishInThread(reply)
    },
  }
  const run = handleMention(deps, makeMentionEvent({ eventId: 'root', ts: threadTs }))
  const queued = handleMention(
    deps,
    makeMentionEvent({ ts: '10.000002', threadTs, userId: 'U1', text: 'original' }),
  )
  await handleMessageChange(deps, change({ text: 'revised' }))
  await queued
  await expect(run).rejects.toThrow('post failed')
  expect(delivery()).toMatchObject({ text: 'revised', consumed_at: expect.any(String) })
  expect(deps.runs.activeJobId('C_LEARNN_TAG', threadTs, 'T1')).toBeUndefined()
  await handleMention(deps, makeMentionEvent({ eventId: 'next', ts: '10.000003', threadTs }))
  expect(anthropic.prompts.filter(p => p.endsWith('Request: revised'))).toHaveLength(1)
  expect(anthropic.prompts.join('\n')).not.toContain('original')
})

async function refineCommand(provider: InMemoryFakeSandboxProvider, publisher: FakeSlackPublisher) {
  const reader = new InMemoryCloneSkillReader({
    '.agents/skills': { refine: '---\nname: refine\ndescription: refine a story\n---\nbody' },
  })
  return {
    skills: await loadSkills(reader),
    admission: await testAdmission(publisher, new SandboxSkillExecutor(provider)),
  }
}

it.each(['active', 'finished'])(
  'routes a command edited into text in FIFO order when the original run is %s',
  async state => {
    const { deps, pending, publisher, anthropic } = setup()
    const threadTs = '10.000001'
    const runs = new ThreadRuns(pending)
    deps.runs = runs
    const posted = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const activeAtPost: boolean[] = []
    deps.publisher = {
      async publishInThread(reply) {
        await publisher.publishInThread(reply)
        if (reply.text === presentInputQueued()) return
        activeAtPost.push(!!runs.activeJobId(reply.channelId, threadTs, 'T1'))
        if (activeAtPost.length === 1) {
          posted.resolve()
          await release.promise
        }
      },
    }
    const root = makeMentionEvent({ eventId: 'root', ts: threadTs, text: 'first' })
    const run = handleMention(deps, root)
    await posted.promise
    await handleMention(
      deps,
      makeMentionEvent({ ts: '10.000002', threadTs, userId: 'U1', text: 'earlier reply' }),
    )
    const ts = '10.000003'
    const text = 'what is the plan?'
    class Sandbox extends InMemoryFakeSandboxProvider {
      override async startJob(request: StartJobRequest) {
        await handleMessageChange(deps, change({ messageTs: ts, text }))
        if (state === 'finished') {
          release.resolve()
          await run
        }
        return super.startJob(request)
      }
    }
    deps.commands = await refineCommand(new Sandbox(), deps.publisher as FakeSlackPublisher)
    const command = makeMentionEvent({
      ts,
      threadTs,
      userId: 'U1',
      eventId: 'command',
      text: 'run refine: story 18',
    })
    await handleMention(deps, command)
    const beforeRelease = [...anthropic.prompts]
    release.resolve()
    await run
    if (state === 'active') expect.soft(beforeRelease).toHaveLength(2)
    expect.soft(activeAtPost).toEqual([true, true, true])
    expect(anthropic.prompts.filter(p => p.includes('Request: '))).toEqual([
      expect.stringContaining('Request: first'),
      expect.stringContaining('Request: earlier reply'),
      expect.stringContaining('Request: what is the plan?'),
    ])
    expect(anthropic.prompts.at(-1)).toContain('<@U1>: earlier reply')
    expect(publisher.replies.filter(r => r.text === presentInputQueued())).toHaveLength(1)
  },
)

it('reports a startup failure for a queued edited command without replaying the first input', async () => {
  const { deps, db, pending, delivery, anthropic, publisher } = setup()
  const threadTs = '10.000001'
  deps.runs = new ThreadRuns(pending)
  const sent: string[] = []
  let attempts = 0
  class Sandbox extends InMemoryFakeSandboxProvider {
    override async startJob(request: StartJobRequest) {
      if (++attempts === 1) throw new Error('startup failed')
      return super.startJob(request)
    }
    override async sendInput(jobId: string, input: string) {
      sent.push(input)
      await super.sendInput(jobId, input)
      await this.complete(jobId)
    }
  }
  deps.commands = await refineCommand(new Sandbox(), deps.publisher as FakeSlackPublisher)
  const root = makeMentionEvent({ eventId: 'root', ts: threadTs, text: 'first' })
  const run = handleMention(deps, root)
  const job = deps.runs.activeJobId(root.channelId, threadTs, root.teamId)!
  const queued = handleMention(
    deps,
    makeMentionEvent({ ts: '10.000002', threadTs, userId: 'U1', text: 'original' }),
  )
  const text = 'run refine: story 18'
  await handleMessageChange(deps, change({ text }))
  await queued
  // The executor reports a failed open in the thread instead of throwing.
  await run
  // The failure is reported once; the edited command is acted on, never replayed.
  expect(delivery()).toMatchObject({ text, consumed_at: expect.any(String) })
  expect(sent).toEqual([])
  expect(publisher.replies.map(r => r.text)).toContainEqual(
    expect.stringContaining("couldn't start the skill session"),
  )
  expect(pending.listPending(job)).toEqual([])
  expect(anthropic.prompts.filter(p => p.endsWith('Request: first'))).toHaveLength(1)
  expect(db.prepare('SELECT * FROM pending_inputs').all()).toEqual([])
})

it('retries an edited mention before new work after its attachment notice fails', async () => {
  const { deps, pending, anthropic, publisher } = setup()
  const threadTs = '10.000001'
  deps.runs = new ThreadRuns(pending)
  deps.publisher = {
    async publishInThread() {
      await handleMessageChange(deps, change({ text: 'revised' }))
      throw new Error('notice failed')
    },
  }
  const event = makeMentionEvent({ ts: '10.000002', threadTs, userId: 'U1', hasAttachments: true })
  await expect(handleMention(deps, event)).rejects.toThrow('notice failed')
  expect(anthropic.prompts).toEqual([])
  deps.publisher = publisher
  const next = makeMentionEvent({ eventId: 'next', ts: '10.000003', threadTs, text: 'new' })
  await handleMention(deps, next)
  expect(anthropic.prompts.filter(p => p.includes('Request: '))).toEqual([
    expect.stringContaining('Request: revised'),
    expect.stringContaining('Request: new'),
  ])
})
it('recovers the same conversation’s queued edits before a new mention after restart', async () => {
  const { deps, db, register, pending, anthropic } = setup()
  const origin = register()
  if (!origin.isNew) throw new Error('expected a new input')
  pending.append('old-job', 'orig', origin)
  await handleMessageChange(deps, change({ text: 'recovered' }))
  deps.runs = new ThreadRuns(new SqlitePendingInputs(db))
  const event = makeMentionEvent({
    eventId: 'next',
    ts: '10.000003',
    threadTs: '10.000001',
    text: 'new',
  })
  await handleMention(deps, { ...event, teamId: 'T2' })
  expect(pending.listPending('old-job')).toEqual(['recovered'])
  await handleMention(deps, event)
  expect(anthropic.prompts.filter(p => p.includes('Request: '))).toEqual([
    expect.stringContaining('Request: new'),
    expect.stringContaining('Request: recovered'),
    expect.stringContaining('Request: new'),
  ])
  expect(pending.listPending('old-job')).toEqual([])
})

it('excludes pending and leased inputs from model history until dispatch', async () => {
  const { deps, register, anthropic } = setup()
  register()
  const threadTs = '10.000001'
  const other = makeMentionEvent({
    eventId: 'waiting',
    threadTs,
    text: 'reserved',
    ts: '10.000003',
  })
  deps.inputs.register({ ...other, threadTs, eventTs: other.ts })
  deps.inputs.lease(other)
  await handleMention(deps, makeMentionEvent({ threadTs, ts: '10.000004', text: 'current' }))
  expect(anthropic.prompts.at(-1)).toBe('current')
})

it.each(['composeNextRunInput', 'ThreadRuns'])(
  '%s keeps the consumed reply for late edit notices and revocation',
  async path => {
    const { deps, pending, publisher, delivery } = setup()
    const threadTs = '10.000001'
    const reply = makeMentionEvent({ userId: 'U1', ts: '10.000002', threadTs, text: 'orig' })
    let original: ReturnType<typeof delivery>
    if (path === 'composeNextRunInput') {
      const origin = deps.inputs.register({
        ...reply,
        threadTs,
        authorId: reply.userId,
        messageTs: reply.ts,
      })
      if (!origin.isNew) throw new Error('expected a new input')
      pending.append('J1', reply.text, origin)
      original = delivery()
      expect(composeNextRunInput({ pending, botUserId }, 'J1')).toEqual([reply.text])
    } else {
      delete deps.pending
      deps.runs = new ThreadRuns(pending)
      const run = handleMention(deps, makeMentionEvent({ eventId: 'root', ts: threadTs }))
      const queued = handleMention(deps, reply)
      original = delivery()
      await Promise.all([run, queued])
      expect(publisher.replies).toContainEqual(
        expect.objectContaining({ text: presentInputQueued() }),
      )
    }
    expect(original).toMatchObject({ text: reply.text, consumed_at: null, revoked_at: null })
    const consumed = delivery()
    const before = publisher.replies.length
    await handleMessageChange(deps, change({}))
    await handleMessageChange(deps, change({ kind: 'deleted', eventId: 'Ev-delete' }))
    expect.soft(consumed).toEqual({ ...original, consumed_at: expect.any(String) })
    expect
      .soft(publisher.replies.slice(before))
      .toMatchObject([{ threadTs, text: expect.stringContaining('already acted on') }])
    expect(delivery()).toEqual({ ...consumed, revoked_at: expect.any(String) })
  },
)

it('preserves revoked text for audit but omits it from the next prompt after recovery', async () => {
  const { deps, db, texts, anthropic } = setup()
  const threadTs = '10.000001'
  await handleMention(deps, makeMentionEvent({ ts: threadTs, text: 'keep', eventId: 'root' }))
  await handleMention(
    deps,
    makeMentionEvent({ ts: '10.000002', threadTs, userId: 'U1', text: 'withdrawn' }),
  )
  await handleMessageChange(deps, change({ kind: 'deleted' }))
  deps.inputs = new SqliteInputStore(db)
  expect(deps.inputs.recoverLeased()).toBe(0)
  expect(texts()).toEqual(['keep', 'withdrawn'])
  await handleMention(
    deps,
    makeMentionEvent({ ts: '10.000003', threadTs, text: 'follow-up', eventId: 'next' }),
  )
  const prompt = anthropic.prompts.at(-1)
  expect(prompt).toContain('follow-up')
  expect(prompt).toContain('keep')
  expect(prompt).not.toContain('withdrawn')
})

it('retains the bot identity from ingestion across store edits in both queues', async () => {
  const { deps, db, register, pending, ingest } = setup()
  const origin = register()
  if (!origin.isNew) throw new Error('expected a new input')
  await ingest('10.000002', 'orig', origin.inputId)
  await ingest('10.000003', 'another')
  const second = change({ messageTs: '10.000003' })
  expect(deps.inputs.edit(change({}), '<@U_BOT> <@U_OTHER> status')).toBe('replaced')
  expect(pending.edit(second.channelId, second.messageTs, '<@U_OTHER> skills', second)).toBe(
    'replaced',
  )
  expect(composeNextRunInput({ pending: new SqlitePendingInputs(db) }, 'J1')).toEqual([
    '<@U_OTHER> status',
    '<@U_OTHER> skills',
  ])
})
describe.each(['registered', 'standalone'])('%s queued changes', path => {
  async function queued() {
    const { deps, pending, publisher, register, ingest, delivery, db } = setup()
    if (path === 'registered') {
      const origin = register()
      if (!origin.isNew) throw new Error('expected a new input')
      pending.append('J1', 'orig', origin)
    } else {
      await ingest('10.000002', 'orig')
    }
    const row =
      path === 'registered' ? delivery : () => db.prepare('SELECT * FROM pending_inputs').get()
    return { deps, pending, publisher, row }
  }

  it('keeps an edit mentioning a teammate in order without a bot ID at dispatch', async () => {
    const { deps, pending, row } = await queued()
    const text = '<@U_OTHER> status'
    await handleMessageChange(deps, change({ text }))
    pending.append('J1', 'last')
    expect(row()).toMatchObject({ text, prior_text: 'orig' })
    expect(composeNextRunInput({ pending }, 'J1')).toEqual([text, 'last'])
    if (path === 'registered') {
      expect(row()).toMatchObject({ text, prior_text: 'orig', consumed_at: expect.any(String) })
    }
    expect(pending.listPending('J1')).toEqual([])
  })

  it.each(['status', 'run refine: private', '// private'])(
    'omits an edit addressed to the bot without a bot ID at dispatch (%s)',
    async prompt => {
      const { deps, pending } = await queued()
      await handleMessageChange(deps, change({ text: `<@${botUserId}> ${prompt}` }))
      expect(composeNextRunInput({ pending }, 'J1')).toEqual([])
    },
  )

  it('omits a reply edited into a human note from the next run', async () => {
    const { deps, pending, publisher } = await queued()
    await handleMessageChange(deps, change({ text: '<@U_BOT> // humans only' }))
    expect(composeNextRunInput({ pending, botUserId }, 'J1')).toEqual([])
    const before = publisher.replies.length
    await handleMessageChange(deps, change({ eventId: 'after-drain', text: 'updated' }))
    expect(publisher.replies).toHaveLength(before)
  })

  it.each(commands)('omits a reply edited to "$text" from bulk input', async ({ text }) => {
    const { deps, pending } = await queued()
    pending.append('J1', 'what skills are available?')
    await handleMessageChange(deps, change({ text }))
    expect(composeNextRunInput({ pending, botUserId }, 'J1')).toEqual([
      'what skills are available?',
    ])
  })

  it.each(['status', '// private', 'stop'])(
    'keeps the original position when "%s" is an intermediate edit',
    async text => {
      const { deps, pending, row } = await queued()
      pending.append('J1', 'last')
      await handleMessageChange(deps, change({ text, editedTs: '11.1' }))
      await handleMessageChange(
        deps,
        change({ eventId: 'newer', editedTs: '11.3', text: 'what changed?' }),
      )
      await handleMessageChange(deps, change({ eventId: 'late', editedTs: '11.2', text: 'skills' }))
      expect.soft(row()).toMatchObject({ text: 'what changed?', prior_text: text })
      expect(composeNextRunInput({ pending, botUserId }, 'J1')).toEqual(['what changed?', 'last'])
    },
  )

  it('ignores a delayed older revision without changing the audit, then accepts a newer empty edit', async () => {
    const { deps, pending, publisher, row } = await queued()
    const before = publisher.replies.length
    await handleMessageChange(deps, change({ editedTs: '11.000002', text: 'latest' }))
    await handleMessageChange(
      deps,
      change({ editedTs: '11.000001', text: 'stale', eventId: 'Ev-stale' }),
    )
    expect.soft(row()).toMatchObject({ text: 'latest', prior_text: 'orig' })
    await handleMessageChange(
      deps,
      change({ editedTs: '11.000003', text: '', eventId: 'Ev-empty' }),
    )
    expect.soft(row()).toMatchObject({ text: '', prior_text: 'latest' })
    expect(composeNextRunInput({ pending, botUserId }, 'J1')).toEqual([''])
    expect(publisher.replies).toHaveLength(before)
  })

  describe.each(['edited', 'deleted'] as const)('message %s', kind => {
    it.each([{ userId: 'U2' }, { teamId: 'T2' }, { threadTs: '10.000009' }])(
      'silently ignores a mismatch %o',
      async mismatch => {
        const { deps, pending, publisher, row } = await queued()
        const before = publisher.replies.length
        const original = row()
        await handleMessageChange(deps, change({ ...mismatch, kind }))
        expect(row()).toEqual(original)
        expect(composeNextRunInput({ pending, botUserId }, 'J1')).toEqual(['orig'])
        expect(publisher.replies).toHaveLength(before)
      },
    )
  })
})

describe('edit/delete of an input waiting in the pending queue (AC-1, AC-3)', () => {
  it('an edit reaches the next run as the edited text, silently', async () => {
    const { deps, pending, publisher, ingest } = setup()
    await ingest('10.000002', '<@U_BOT> original')
    const before = publisher.replies.length
    await handleMessageChange(deps, change({}))
    expect(composeNextRunInput({ pending, botUserId }, 'J1')).toEqual(['edited'])
    expect(publisher.replies).toHaveLength(before)
  })

  it('a delete removes the input: the next run omits it', async () => {
    const { deps, pending, ingest } = setup()
    await ingest('10.000002', '<@U_BOT> gone')
    await ingest('10.000003', '<@U_BOT> kept')
    await handleMessageChange(deps, change({ kind: 'deleted' }))
    expect(composeNextRunInput({ pending, botUserId }, 'J1')).toEqual(['kept'])
  })

  it('control: a change to a message that is not queued is a silent no-op', async () => {
    const { deps, pending, publisher, ingest } = setup()
    await ingest('10.000009', '<@U_BOT> other')
    const before = publisher.replies.length
    await handleMessageChange(deps, change({}))
    expect(pending.listPending('J1')).toEqual(['other'])
    expect(publisher.replies).toHaveLength(before)
  })
})

describe('inputs-store path is unchanged when deps.pending is wired (not in the queue)', () => {
  it('control: an edit of a store input not in the queue is applied silently', async () => {
    const { deps, publisher, register, texts } = setup()
    register()
    await handleMessageChange(deps, change({ text: 'edited' }))
    expect(texts()).toEqual(['edited'])
    expect(publisher.replies).toEqual([])
  })

  it('control: a delete of a store input not in the queue removes it', async () => {
    const { deps, register, texts } = setup()
    register()
    await handleMessageChange(deps, change({ kind: 'deleted' }))
    expect(texts()).toEqual([])
  })

  it('control: an edit of an input already acted on posts the notice', async () => {
    const { deps, publisher, texts } = setup()
    await handleMention(
      deps,
      makeMentionEvent({
        userId: 'U1',
        ts: '10.000002',
        threadTs: '10.000001',
        text: '<@U_BOT> hello',
        eventId: 'E1',
      }),
    )
    const before = publisher.replies.length
    await handleMessageChange(deps, change({ text: 'edited' }))
    expect(texts()).toEqual(['<@U_BOT> hello'])
    const notice = publisher.replies.slice(before)
    expect(notice).toHaveLength(1)
    expect(notice[0]?.text).toMatch(/already acted on/)
  })
})
