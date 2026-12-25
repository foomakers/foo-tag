import { dashboardSchema, dayKey, monthKey, providerMonthKey } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it } from 'vitest'
import { readDashboard, type DashboardDeps } from './dashboard.js'

const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const eve = { id: 'g-3', email: 'eve@example.com', name: 'Eve' }
const carl = { id: 'g-4', email: 'carl@example.com', name: 'Carl' }
const dan = { id: 'g-5', email: 'dan@example.com', name: 'Dan' }
const NOW = Date.now()
const HOUR = 3_600_000
const at = new Date(NOW)
const down = () => Promise.reject(new Error('store down'))
/** Slack ts `seconds` before now. */
const ts = (seconds: number) => `${Math.floor(NOW / 1000) - seconds}.000100`
const iso = (slackTs: string) => new Date(Number(slackTs) * 1000).toISOString()

type State = 'pending' | 'leased' | 'consumed' | 'completed'
type Thread = { teamId: string; channelId: string; threadTs: string }
const A = { teamId: 'T1', channelId: 'C1', threadTs: ts(300) }
const B = { teamId: 'T1', channelId: 'C1', threadTs: ts(200) }
const C = { teamId: 'T1', channelId: 'C2', threadTs: ts(100) }
const jobOf = (t: Thread) => `${t.teamId}/${t.channelId}/${t.threadTs}`

/**
 * Ada is org admin with no link. Bob (U2) and Carl (U3, admin of C1) are linked in T1; Dan is U9 of
 * another workspace; Eve is not linked.
 */
async function setup(over: Partial<Omit<DashboardDeps, 'ports'>> = {}) {
  const { ports } = openSqliteStorage()
  const { inputs, consoleIdentity, orgRoles, identityLinks, allowlist } = ports.collaboration
  for (const user of [ada, bob, eve, carl, dan]) await consoleIdentity.recordUser(user)
  await orgRoles.seedOrgAdmins([ada.email])
  await orgRoles.claimSeed(ada)
  const link = (teamId: string, userId: string, account: typeof bob) =>
    identityLinks.link({ user: { teamId, userId }, generation: 0, account })
  await link('T1', 'U2', bob)
  await link('T1', 'U3', carl)
  await link('T2', 'U9', dan)
  await allowlist.add('C1', 'U3', 'admin')

  let events = 0
  /** One direct message of `authorId` in the thread, brought to `state`; returns its event id. */
  const say = async (thread: Thread, authorId: string, state: State, eventTs = ts(60)) => {
    const input = { ...thread, eventId: `E${++events}`, text: 'secret', authorId, eventTs }
    await inputs.register(input)
    if (state !== 'pending') await inputs.lease(input)
    if (state === 'consumed' || state === 'completed') await inputs.consume(input)
    if (state === 'completed') await inputs.complete(input)
    return input.eventId
  }
  const deps: DashboardDeps = {
    ports,
    channels: [{ channelId: 'C1', repo: 'o/r' }, { channelId: 'C2' }, { channelId: '-1001' }],
    sandboxOf: () => 'docker-pi',
    providers: ['anthropic'],
    probes: [
      { client: 'Slack', check: async () => true },
      { client: 'Telegram', check: async () => true },
    ],
    now: () => NOW,
    ...over,
  }
  const read = async (who: { id: string }) => {
    const dashboard = await readDashboard(deps, who.id)
    expect(dashboardSchema.parse(dashboard)).toEqual(dashboard)
    expect(JSON.stringify(dashboard)).not.toContain('secret')
    return dashboard
  }
  const threads = async (who: { id: string }) => {
    const { work } = await read(who)
    return work.threads.available ? work.threads.value : 'unavailable'
  }
  const states = async (who: { id: string } = ada) => {
    const rows = await threads(who)
    return rows === 'unavailable' ? rows : rows.map(r => [r.threadTs, r.state])
  }
  const alerts = async (who: { id: string }) => {
    const { alerts: found } = await read(who)
    return found.available ? found.value : 'unavailable'
  }
  /** A refused request of the thread's run, under a limit of one micro-dollar on `scope`. */
  const refuse = async (scope: 'run' | 'job' | 'day', runId: string, jobId: string) => {
    await ports.session.setTariff('m', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
    await ports.session.setLimit(scope, 1)
    const request = { runId, jobId, model: 'm', provider: 'anthropic' }
    await ports.session.checkBudget({ ...request, promptTokens: 5, maxOutputTokens: 5 }, at)
  }
  const fail = async (runId: string, state: 'failed' | 'uncertain') => {
    const id = await ports.integrity.recordPlanned({ runId, type: 'crm.create', input: {} })
    await ports.integrity.transitionOperation(id, { from: 'planned', to: 'in_flight' })
    await ports.integrity.transitionOperation(id, { from: 'in_flight', to: state })
  }
  return { ports, deps, say, read, threads, states, alerts, refuse, fail }
}

describe('thread visibility (AC1)', () => {
  /** A: started by Bob. B: started by U9, Bob took part. C: U9 only. */
  const threeThreads = async () => {
    const s = await setup()
    await s.say(A, 'U2', 'consumed', ts(300))
    await s.say(B, 'U9', 'completed', ts(200))
    await s.say(B, 'U2', 'pending', ts(150))
    await s.say(C, 'U9', 'consumed', ts(100))
    return s
  }

  it.each([
    { who: 'an org admin', user: ada, scope: 'all', sees: [A, B, C] },
    { who: 'a member', user: bob, scope: 'own', sees: [A, B] },
    { who: 'a channel admin, as a member', user: carl, scope: 'own', sees: [] },
    { who: 'the same user id of another workspace', user: dan, scope: 'own', sees: [] },
    { who: 'an unlinked user', user: eve, scope: 'unlinked', sees: [] },
  ])('shows $who the right threads', async ({ user, scope, sees }) => {
    const { read, states } = await threeThreads()
    const seen = await states(user)
    expect((seen as string[][]).map(([t]) => t).sort()).toEqual(sees.map(t => t.threadTs).sort())
    expect((await read(user)).work.scope).toBe(scope)
  })

  it('takes a passive or withdrawn message for no participation', async () => {
    const { ports, say, states } = await setup()
    await say(C, 'U9', 'consumed')
    const { inputs } = ports.collaboration
    const passive = { ...C, eventId: 'P1', text: 'hm', authorId: 'U2', eventTs: ts(50) }
    await inputs.register({ ...passive, passive: true })
    expect(await states(bob)).toEqual([])
  })
})

describe('running work (AC2)', () => {
  it('tells running, queued and blocked threads, most recent first, without idle ones', async () => {
    const { ports, say, states, refuse } = await setup()
    const idle = { ...A, threadTs: ts(900) }
    const blocked = { ...A, threadTs: ts(800) }
    const parked = { ...A, threadTs: ts(700) }
    const skill = { ...A, threadTs: ts(600) }
    const waiting = { ...A, threadTs: ts(500) }
    for (const [t, ago] of [
      [idle, 50],
      [blocked, 40],
      [parked, 30],
      [skill, 20],
      [waiting, 10],
    ] as const)
      await say(t, 'U2', 'completed', ts(ago))
    const event = await say(blocked, 'U2', 'completed', ts(40))
    await refuse('run', `${jobOf(blocked)}/${event}`, jobOf(blocked))
    await ports.execution.runCheckpoints.put({
      conversation: `${parked.teamId}:${parked.channelId}:${parked.threadTs}`,
      runId: 'run-1',
      sessionId: 's1',
      progressText: 'secret',
      startedAt: NOW - 1000,
      continuation: 1,
      answeredToolIds: [],
      posted: false,
    })
    const record = { at: new Date(NOW).toISOString() }
    await ports.session.putThreadRun({ ...skill, ...record, id: 'r1', state: 'running' })
    await ports.session.putThreadRun({ ...waiting, ...record, id: 'r2', state: 'queued' })
    const found = Object.fromEntries((await states()) as string[][])
    expect(found).toEqual({
      [blocked.threadTs]: 'blocked',
      [parked.threadTs]: 'running',
      [skill.threadTs]: 'running',
      [waiting.threadTs]: 'queued',
    })
  })

  it('prefers running over queued, and queued over blocked', async () => {
    const { say, states, refuse } = await setup()
    await refuse('job', 'x', jobOf(A))
    await say(A, 'U2', 'completed')
    expect(await states()).toEqual([[A.threadTs, 'blocked']])
    await say(A, 'U2', 'pending')
    expect(await states()).toEqual([[A.threadTs, 'queued']])
    await say(A, 'U2', 'consumed')
    expect(await states()).toEqual([[A.threadTs, 'running']])
  })

  it('names the repository of the thread, not only the one of the channel', async () => {
    const { ports, say, threads } = await setup()
    await ports.config.putChannelDefaults({ channelId: 'C1', repos: ['o/r', 'o/api'] })
    await ports.collaboration.threadSettings.setThreadSettings(A, { repo: 'o/api' })
    await say(A, 'U1', 'consumed')
    await say(B, 'U1', 'consumed')
    const rows = await threads(ada)
    const repoOf = ({ threadTs }: Thread) =>
      rows !== 'unavailable' && rows.find(r => r.threadTs === threadTs)
    expect(repoOf(A)).toMatchObject({ repo: 'o/api', sandbox: 'docker-pi' })
    expect(repoOf(B)).not.toHaveProperty('repo')
  })

  it('describes a thread: client, repository, sandbox and last activity', async () => {
    const { ports, say, threads } = await setup()
    await say(A, 'U2', 'pending', ts(30))
    await say(C, 'U2', 'pending', ts(20))
    const telegram = { teamId: 'telegram', channelId: '-1001', threadTs: '17' }
    await say(telegram, '42', 'pending', '17')
    const later = { at: new Date(NOW).toISOString() }
    await ports.session.putThreadRun({ ...C, ...later, id: 'r1', state: 'queued' })
    expect(await threads(ada)).toEqual([
      {
        channelId: 'C2',
        threadTs: C.threadTs,
        platform: 'Slack',
        state: 'queued',
        lastActivityAt: later.at,
      },
      {
        channelId: 'C1',
        threadTs: A.threadTs,
        platform: 'Slack',
        repo: 'o/r',
        sandbox: 'docker-pi',
        state: 'queued',
        lastActivityAt: iso(ts(30)),
      },
      { channelId: '-1001', threadTs: '17', platform: 'Telegram', state: 'queued' },
    ])
  })

  it('drops work with no sign of life for 24 hours: its process is gone', async () => {
    const { deps, ports, say } = await setup()
    await say(A, 'U2', 'consumed')
    await say(B, 'U2', 'pending')
    const old = { ...C, id: 'r1', at: new Date(NOW).toISOString() }
    await ports.session.putThreadRun({ ...old, state: 'running' })
    const later = await readDashboard({ ...deps, now: () => NOW + 25 * HOUR }, ada.id)
    expect(later.work.threads).toEqual({ available: true, value: [] })
  })
})

describe('month costs (AC2)', () => {
  it('shows USD per provider against its cap, and enabled providers without spend', async () => {
    const { ports, read } = await setup({ providers: ['anthropic', 'openai'] })
    await ports.session.setProviderCap('anthropic', 150_000_000)
    const keys = { run: 'r', job: 'j', day: dayKey(at) }
    const spend = (provider: string, micro: number) =>
      ports.session.addSpend({ ...keys, month: providerMonthKey(provider, at) }, micro)
    await spend('anthropic', 123_000_000)
    await spend('openrouter', 14_500_000)
    // Everyone signed in sees the costs.
    for (const who of [ada, bob, eve])
      expect((await read(who)).costs).toEqual({
        available: true,
        value: {
          month: monthKey(at),
          providers: [
            { provider: 'anthropic', usedUsd: 123, capUsd: 150 },
            { provider: 'openai', usedUsd: 0 },
            { provider: 'openrouter', usedUsd: 14.5 },
          ],
        },
      })
  })
})

describe('alerts (AC2)', () => {
  it('shows caps and connectors to everyone', async () => {
    const { ports, alerts } = await setup()
    const { session, connectors } = ports
    await session.setProviderCap('anthropic', 100)
    await session.addSpend(
      { run: 'r', job: 'j', day: dayKey(at), month: providerMonthKey('anthropic', at) },
      80,
    )
    await session.recordCapAlert('anthropic', at)
    await connectors.state.markUnavailable('linear', 'revoked')
    await connectors.state.markAvailable('github')
    const cap = { kind: 'cap', provider: 'anthropic', spentUsd: 0.00008, capUsd: 0.0001 }
    const linear = { kind: 'connector', connector: 'linear', reason: 'revoked' }
    for (const who of [ada, bob, eve])
      expect(await alerts(who)).toEqual([{ ...cap, reached: false }, linear])

    await session.setTariff('m', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
    const request = { runId: 'r', jobId: 'j', model: 'm', provider: 'anthropic' }
    await session.checkBudget({ ...request, promptTokens: 50, maxOutputTokens: 1 }, at)
    expect(await alerts(eve)).toEqual([{ ...cap, reached: true }, linear])
  })

  it('shows a reached cap even when no 80% alert was recorded', async () => {
    const { ports, alerts } = await setup()
    await ports.session.setProviderCap('anthropic', 100)
    await ports.session.setTariff('m', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
    const request = { runId: 'r', jobId: 'j', model: 'm', provider: 'anthropic' }
    await ports.session.checkBudget({ ...request, promptTokens: 200, maxOutputTokens: 1 }, at)
    expect(await alerts(eve)).toEqual([{ kind: 'cap', provider: 'anthropic', reached: true }])
  })

  it('shows a thread failure to those who see the thread', async () => {
    const { say, alerts, refuse, fail } = await setup()
    const mine = await say(A, 'U2', 'completed')
    const other = await say(C, 'U9', 'completed')
    await fail(JSON.stringify(['T1', 'C1', mine]), 'uncertain')
    await fail(JSON.stringify(['T1', 'C2', other]), 'failed')
    await refuse('run', `${jobOf(A)}/${mine}`, jobOf(A))
    await refuse('run', `${jobOf(C)}/${other}`, jobOf(C))
    const inA = { channelId: 'C1', threadTs: A.threadTs }
    const inC = { channelId: 'C2', threadTs: C.threadTs }
    const operation = { kind: 'operation', type: 'crm.create', at: expect.any(String) }
    const ofA = [
      { kind: 'blocked', limit: 'run', ...inA },
      { ...operation, state: 'uncertain', ...inA },
    ]
    const ofC = [
      { kind: 'blocked', limit: 'run', ...inC },
      { ...operation, state: 'failed', ...inC },
    ]
    expect(await alerts(bob)).toEqual(ofA)
    expect(await alerts(eve)).toEqual([])
    const all = await alerts(ada)
    expect(all).toHaveLength(4)
    expect(all).toEqual(expect.arrayContaining([...ofA, ...ofC]))
  })

  it('shows a failure of an unknown thread to org admins only', async () => {
    const { alerts, refuse, fail } = await setup()
    await fail('job-9', 'failed')
    await fail('not json [', 'failed')
    await refuse('run', 'run-9', 'job-9')
    expect(await alerts(ada)).toEqual([
      { kind: 'blocked', limit: 'run' },
      { kind: 'operation', type: 'crm.create', state: 'failed', at: expect.any(String) },
      { kind: 'operation', type: 'crm.create', state: 'failed', at: expect.any(String) },
    ])
    expect(await alerts(bob)).toEqual([])
  })

  it('shows a limit that stops everybody to everybody', async () => {
    const { alerts, refuse } = await setup()
    await refuse('day', 'r', 'j')
    expect(await alerts(eve)).toEqual([{ kind: 'blocked', limit: 'day' }])
  })

  it('forgets operations after 24 hours', async () => {
    const { deps, fail } = await setup()
    await fail('job-9', 'failed')
    const later = await readDashboard({ ...deps, now: () => NOW + 25 * HOUR }, ada.id)
    expect(later.alerts).toEqual({ available: true, value: [] })
  })
})

describe('service status and unavailable reads (AC2)', () => {
  it('is operational when the store and every client answer', async () => {
    const { read } = await setup()
    expect((await read(eve)).status).toEqual({
      state: 'operational',
      clients: ['Slack', 'Telegram'],
      down: [],
    })
  })

  it.each([
    ['answers no', async () => false],
    ['throws', down],
  ])('is degraded, naming the client, when a probe %s', async (_, check) => {
    const { read } = await setup({ probes: [{ client: 'Telegram', check }] })
    const { status, work, costs, alerts } = await read(ada)
    expect(status).toEqual({ state: 'degraded', clients: ['Telegram'], down: ['Telegram'] })
    expect([work.threads.available, costs.available, alerts.available]).toEqual([true, true, true])
  })

  const missing = async () => ({ available: false }) as const
  it.each([
    { name: 'month spend', port: 'session', read: { providerMonths: down }, cards: ['costs'] },
    { name: 'cap alerts', port: 'session', read: { capAlerts: down }, cards: ['alerts'] },
    { name: 'operations', port: 'integrity', read: { failuresSince: missing }, cards: ['alerts'] },
    { name: 'connectors', port: 'connectors', read: { state: { list: down } }, cards: ['alerts'] },
    { name: 'run records', port: 'session', read: { threadRuns: missing }, cards: ['work'] },
    {
      name: 'checkpoints',
      port: 'execution',
      read: { runCheckpoints: { active: missing } },
      cards: ['work'],
    },
    {
      name: 'budget blocks',
      port: 'session',
      read: { activeBlocks: down },
      cards: ['work', 'alerts'],
    },
  ])('marks only the cards using $name when that read fails', async ({ port, read, cards }) => {
    const { deps } = await setup()
    const ports = { ...deps.ports, [port]: { ...deps.ports[port as 'session'], ...read } }
    const { status, work, costs, alerts } = await readDashboard({ ...deps, ports }, ada.id)
    const available = {
      work: work.threads.available,
      costs: costs.available,
      alerts: alerts.available,
    }
    const lost = Object.entries(available).filter(([, ok]) => !ok)
    expect(lost.map(([card]) => card)).toEqual(cards)
    expect(status).toMatchObject({ state: 'degraded', down: ['storage'] })
  })

  it('shows no thread when the role cannot be read', async () => {
    const { deps } = await setup()
    const orgRoles = { ...deps.ports.collaboration.orgRoles, isOrgAdmin: down }
    const collaboration = { ...deps.ports.collaboration, orgRoles }
    const ports = { ...deps.ports, collaboration }
    await expect(readDashboard({ ...deps, ports }, ada.id)).rejects.toThrow('store down')
  })
})
