import { afterEach, describe, it, expect, vi } from 'vitest'
import { makeTestConfig, boundChannel, withChannels } from '@learnn/shared/test-utils'
import { testAdmission } from '@learnn/session/test-utils'
import {
  openTestDb,
  SqliteRawEventStore,
  SqliteInputStore,
  SqliteAllowlistStore,
  runAllowlistMigration,
} from '@learnn/storage-sqlite'
import { createLogger } from '@learnn/shared'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { createSlackApp, receiveEvent, type SlackMessageEvent } from '@learnn/slack'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention, type MentionPipelineDeps } from '@learnn/session'
import { FakeSkillExecutor, scriptCoordinator } from '@learnn/session/test-utils'

const logger = createLogger('silent')
const refusal = expect.stringMatching(/non (sei autorizzat|hai accesso).*canale/i)

/**
 * End-to-end contract over transport + pipeline on one shared database: a mention
 * yields one in-thread reply, and a Slack retry of the same event collapses to a
 * single reply (AC-1, AC-3). Real schema, fakes for Slack publish and Anthropic.
 */
describe('mention→reply flow contract', () => {
  async function wire(post?: (body: URLSearchParams) => Response) {
    const db = openTestDb()
    const config = makeTestConfig({ commandAllowlist: ['U1', 'U_HUMAN'] })
    runAllowlistMigration(db)
    const allowlist = new SqliteAllowlistStore(db)
    await allowlist.add(boundChannel(config).channelId, 'U_HUMAN', 'allowlist')
    const inputs = new SqliteInputStore(db)
    const publisher = new FakeSlackPublisher()
    const anthropic = scriptCoordinator({
      verdict: { verdict: 'answerable', confidence: 'high' },
      answer: 'the answer',
    })
    const backlog = new FakeGitHubBacklogApi()
    const executor = new FakeSkillExecutor()
    const refine = {
      name: 'refine',
      path: '.agents/skills/refine/SKILL.md',
      frontmatter: { name: 'refine', description: 'Refine', connectors: [], levels: [] },
    }
    const commands = {
      skills: { runnable: [refine], errors: [] },
      admission: await testAdmission(publisher, executor),
    }
    const deps: MentionPipelineDeps = {
      ...withChannels(config),
      allowlist,
      inputs,
      anthropic,
      publisher,
      backlog,
      logger,
      commands,
    }
    const process = (event: SlackMessageEvent): Promise<void> => handleMention(deps, event)
    if (post) {
      // Exercise Bolt's real retry policy below chat.postMessage, without opening a socket.
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (String(url).endsWith('/auth.test')) return Response.json({ ok: true })
        expect(String(url)).toMatch(/\/chat\.postMessage$/)
        return post(new URLSearchParams(String(init.body)))
      })
      const rawEvents = new SqliteRawEventStore(db)
      deps.publisher = createSlackApp({ config, rawEvents, process }).publisher
    }
    const deliver = (event: SlackMessageEvent): Promise<void> => {
      const rawEvents = new SqliteRawEventStore(db)
      return receiveEvent(
        { rawEvents, botUserId: config.channel.botUserId, process },
        event,
        async () => {},
      )
    }
    return { deliver, publisher, inputs, allowlist, anthropic, backlog, executor }
  }
  it('posts exactly one reply for a mention', async () => {
    const { deliver, publisher, inputs } = await wire()
    await deliver(makeMentionEvent({ ts: '10.1' }))
    expect(await inputs.count()).toBe(1)
    expect(publisher.replies).toEqual([
      { channelId: 'C_FOO_TAG', threadTs: '10.1', text: 'the answer' },
    ])
  })

  it('collapses a retried delivery to exactly one reply (AC-3)', async () => {
    const { deliver, publisher } = await wire()
    const event = makeMentionEvent({ ts: '11.1' })
    await deliver(event)
    await deliver(event)
    expect(publisher.replies).toHaveLength(1)
  })

  it('ignores a non-mention message', async () => {
    const { deliver, publisher } = await wire()
    await deliver(makeMentionEvent({ text: 'no mention here' }))
    expect(publisher.replies).toEqual([])
  })

  it.each(['allowlist', 'admin'] as const)(
    'registers and runs a command with only %s access',
    async grant => {
      const { deliver, allowlist, executor, inputs, publisher, anthropic } = await wire()
      const event = makeMentionEvent({ userId: 'U1', text: '<@U_BOT> run refine: #21' })
      await allowlist.add(event.channelId, event.userId, grant)
      await deliver(event)
      expect(await inputs.count()).toBe(1)
      expect(executor.invocations).toMatchObject([{ skill: 'refine', input: '#21' }])
      expect(publisher.replies).toMatchObject([{ text: 'ran refine with: #21' }])
      expect(anthropic.prompts).toEqual([])
    },
  )

  it.each([
    'help',
    'sono <@U_HUMAN>',
    'run refine: #21',
    'status',
    'skills',
    'list open issues',
    'issue #7',
  ])(
    'refuses "%s" before registration or external work for a user allowed elsewhere',
    async prompt => {
      const { deliver, allowlist, inputs, publisher, anthropic, backlog, executor } = await wire()
      await allowlist.add('C_OTHER', 'U2', 'admin')
      const event = makeMentionEvent({
        userId: 'U2',
        threadTs: '10.1',
        text: `<@U_BOT> ${prompt}`,
        hasAttachments: prompt === 'help',
      })
      await deliver(event)
      expect(await inputs.count()).toBe(0)
      expect(publisher.replies).toEqual([
        { channelId: event.channelId, threadTs: '10.1', text: refusal },
      ])
      expect(anthropic.prompts).toEqual([])
      expect(executor.invocations).toEqual([])
      expect(backlog.listCalls).toEqual([])
      expect(backlog.getCalls).toEqual([])
    },
  )

  it('refuses once on an empty channel even when a grant arrives before a Slack retry', async () => {
    const { deliver, allowlist, publisher, inputs, anthropic } = await wire()
    const event = makeMentionEvent()
    await allowlist.remove(event.channelId, event.userId, 'allowlist')
    await deliver(event)
    await deliver(event)
    await allowlist.add(event.channelId, event.userId, 'allowlist')
    await deliver(event)
    expect(publisher.replies).toEqual([
      { channelId: event.channelId, threadTs: event.ts, text: refusal },
    ])
    expect(await inputs.count()).toBe(0)
    expect(anthropic.prompts).toEqual([])
    await deliver({ ...event, eventId: 'Ev2', ts: '1700000000.000200' })
    expect(publisher.replies[1]?.text).toBe('the answer')
    expect(await inputs.count()).toBe(1)
  })

  it('retries only the unsent refusal after a grant, even on concurrent redelivery', async () => {
    const { deliver, allowlist, publisher, inputs, executor } = await wire()
    const event = makeMentionEvent({
      userId: 'U2',
      threadTs: '10.1',
      text: '<@U_BOT> run refine: #21',
    })
    const publish = publisher.publishInThread.bind(publisher)
    const unsent = Object.assign(new Error('before send'), { posted: false })
    publisher.publishInThread = async () => {
      throw unsent
    }
    await expect(deliver(event)).rejects.toThrow('before send')
    await allowlist.add(event.channelId, event.userId, 'allowlist')
    await expect(deliver(event)).rejects.toThrow('before send')
    publisher.publishInThread = publish
    const retry = { ...event, threadTs: '20.2' }
    await Promise.all([deliver(retry), deliver(retry)])
    await deliver(event)
    expect(publisher.replies).toEqual([
      { channelId: event.channelId, threadTs: '10.1', text: refusal },
    ])
    expect(await inputs.count()).toBe(0)
    expect(executor.invocations).toEqual([])
  })

  it('leaves a refusal with unknown delivery status alone on retry', async () => {
    const { deliver, publisher, inputs } = await wire()
    const event = makeMentionEvent({ userId: 'U2' })
    const publish = publisher.publishInThread.bind(publisher)
    publisher.publishInThread = async reply => {
      await publish(reply)
      throw new Error('response lost')
    }
    await expect(deliver(event)).rejects.toThrow('response lost')
    publisher.publishInThread = publish
    await deliver(event)
    expect(publisher.replies).toHaveLength(1)
    expect(await inputs.count()).toBe(0)
  })

  describe('refusal delivery through Bolt', () => {
    const event = makeMentionEvent({
      userId: 'U2',
      threadTs: '10.1',
      text: '<@U_BOT> run refine: #21',
    })

    afterEach(async () => {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    })

    function failPost(error: string): Response {
      if (error === 'AggregateError') {
        const errors = ['::1', '127.0.0.1'].map(address =>
          Object.assign(new Error('connect'), {
            code: 'ECONNREFUSED',
            syscall: 'connect',
            address,
          }),
        )
        throw new TypeError('fetch failed', { cause: new AggregateError(errors) })
      }
      if (
        [
          'CERT_HAS_EXPIRED',
          'DEPTH_ZERO_SELF_SIGNED_CERT',
          'ERR_TLS_CERT_ALTNAME_INVALID',
        ].includes(error)
      ) {
        const cause = Object.assign(new Error(error), { code: error })
        throw new TypeError('fetch failed', { cause })
      }
      if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(error)) {
        const cause = Object.assign(new Error(error), { code: error })
        throw new TypeError('fetch failed', { cause })
      }
      return Response.json({ ok: false, error })
    }

    function rateLimit(error: string): Response {
      const headers = { 'Retry-After': '2' }
      if (error === 'HTTP 429') return new Response(null, { status: 429, headers })
      return Response.json({ ok: false, error }, { headers })
    }

    it.each([
      'request_timeout',
      'invalid_form_data',
      'restricted_action_thread_locked',
      'accesslimited',
      'org_login_required',
      'team_added_to_org',
      'app_access_restricted',
      'enterprise_is_restricted',
      'two_factor_setup_required',
      'not_allowed_token_type',
      'messages_tab_disabled',
      'team_not_found',
      'ENOTFOUND',
      'EAI_AGAIN',
      'ECONNREFUSED',
      'AggregateError',
      'CERT_HAS_EXPIRED',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'ERR_TLS_CERT_ALTNAME_INVALID',
      'HTTP 429',
    ])('retries a confirmed %s rejection once after recovery and a grant', async rejection => {
      vi.useFakeTimers()
      let recovered = false
      let rejected = 0
      const accepted: URLSearchParams[] = []
      const { deliver, allowlist, inputs, executor } = await wire(body => {
        if (recovered) {
          accepted.push(body)
          return Response.json({ ok: true })
        }
        rejected++
        if (rejection === 'HTTP 429') return rateLimit(rejection)
        return failPost(rejection)
      })
      const failed = expect(deliver(event)).rejects.toThrow()
      await vi.runAllTimersAsync()
      await failed
      await allowlist.add(event.channelId, event.userId, 'allowlist')
      recovered = true
      const retry = { ...event, threadTs: '20.2' }
      const deliveries = Promise.all([deliver(retry), deliver(retry)])
      if (rejection === 'HTTP 429') {
        await vi.advanceTimersByTimeAsync(1999)
        expect(accepted).toHaveLength(0)
        await vi.advanceTimersByTimeAsync(1)
      }
      await deliveries
      await deliver(event)
      expect(accepted).toHaveLength(1)
      // Repeated rate limits exhaust one automatic retry, then need redelivery.
      expect(rejected).toBe(rejection === 'HTTP 429' ? 2 : 1)
      expect(accepted[0]?.get('thread_ts')).toBe('10.1')
      expect(accepted[0]?.get('text')).toEqual(refusal)
      expect(await inputs.count()).toBe(0)
      expect(executor.invocations).toEqual([])
    })

    it.each([
      { error: 'HTTP 429', duplicate: false },
      { error: 'HTTP 429', duplicate: true },
      { error: 'ratelimited', duplicate: false },
      { error: 'rate_limited', duplicate: false },
    ])(
      'retries $error once at Retry-After (duplicate=$duplicate)',
      async ({ error, duplicate }) => {
        vi.useFakeTimers()
        const accepted: URLSearchParams[] = []
        let attempts = 0
        const { deliver, allowlist, inputs, executor } = await wire(body => {
          attempts++
          if (attempts === 1) return rateLimit(error)
          accepted.push(body)
          return Response.json({ ok: true })
        })
        const first = Promise.allSettled([deliver(event)])
        await vi.advanceTimersByTimeAsync(1000)
        await allowlist.add(event.channelId, event.userId, 'allowlist')
        const retry = duplicate ? deliver({ ...event, threadTs: '20.2' }) : undefined
        await vi.advanceTimersByTimeAsync(999)
        expect(attempts).toBe(1)
        await vi.advanceTimersByTimeAsync(1)
        await retry
        expect(accepted).toHaveLength(1)
        expect(accepted[0]?.get('thread_ts')).toBe('10.1')
        expect(accepted[0]?.get('text')).toEqual(refusal)
        expect(await first).toMatchObject([{ status: 'fulfilled' }])
        expect(await inputs.count()).toBe(0)
        expect(executor.invocations).toEqual([])
      },
    )

    it('waits one second for a platform rate limit without Retry-After', async () => {
      vi.useFakeTimers()
      let attempts = 0
      const { deliver } = await wire(() => {
        attempts++
        return attempts === 1 ? failPost('rate_limited') : Response.json({ ok: true })
      })
      const first = deliver(event)
      await vi.advanceTimersByTimeAsync(999)
      expect(attempts).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      await first
      expect(attempts).toBe(2)
    })

    it('stops when the rate-limit retry loses its response', async () => {
      vi.useFakeTimers()
      let attempts = 0
      const { deliver } = await wire(() => {
        attempts++
        if (attempts === 1) return rateLimit('HTTP 429')
        return failPost('ECONNRESET')
      })
      await Promise.all([
        expect(deliver(event)).rejects.toThrow('fetch failed'),
        vi.runAllTimersAsync(),
      ])
      await deliver(event)
      expect(attempts).toBe(2)
    })

    it.each(['ECONNRESET', 'ETIMEDOUT', 'internal_error', 'fatal_error', 'unknown_error'])(
      'does not replay a refusal after an ambiguous %s failure',
      async failure => {
        let attempts = 0
        const { deliver, inputs, executor } = await wire(() => {
          attempts++
          return failPost(failure)
        })
        await expect(deliver(event)).rejects.toThrow()
        await Promise.all([deliver(event), deliver(event)])
        expect(attempts).toBe(1)
        expect(await inputs.count()).toBe(0)
        expect(executor.invocations).toEqual([])
      },
    )

    it('never sends a second POST when Slack accepts a refusal but the response is lost', async () => {
      vi.useFakeTimers()
      let attempts = 0
      const accepted: Array<string | null> = []
      const { deliver, allowlist, inputs, executor } = await wire(body => {
        attempts++
        // A rejection on a hidden SDK retry says nothing about the first POST.
        if (attempts === 2) return Response.json({ ok: false, error: 'rate_limited' })
        accepted.push(body.get('text'))
        if (attempts === 1) throw new Error('request_timeout')
        return Response.json({ ok: true })
      })
      const failed = expect(deliver(event)).rejects.toThrow()
      await vi.runAllTimersAsync()
      await failed
      await allowlist.add(event.channelId, event.userId, 'allowlist')
      await deliver(event)
      await deliver(event)
      expect.soft(accepted).toEqual([refusal])
      expect(attempts).toBe(1)
      expect(await inputs.count()).toBe(0)
      expect(executor.invocations).toEqual([])
    })
  })

  it('keeps accepted input but refuses new messages after removal mid-thread', async () => {
    const { deliver, allowlist, inputs, publisher, executor } = await wire()
    const event = makeMentionEvent({ ts: '10.1' })
    await deliver(event)
    await allowlist.remove(event.channelId, event.userId, 'allowlist')
    await deliver(event)
    await deliver({
      ...event,
      eventId: 'Ev2',
      ts: '10.2',
      threadTs: event.ts,
      text: '<@U_BOT> run refine: #21',
    })
    expect(publisher.replies).toMatchObject([
      { text: 'the answer' },
      { threadTs: event.ts, text: refusal },
    ])
    expect(executor.invocations).toEqual([])
    expect(
      await inputs.readConversation({ ...event, threadTs: event.ts, limit: 10 }),
    ).toMatchObject([{ eventId: event.eventId, authorId: event.userId }])
  })
})
