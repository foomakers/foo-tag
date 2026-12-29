import {
  channelPlatform,
  dayKey,
  isTelegramChat,
  monthKey,
  UNAVAILABLE,
  type ActiveBlock,
  type ActiveRun,
  type CapAlert,
  type ChatUser,
  type ClientProbe,
  type ConnectorState,
  type Dashboard,
  type DashboardAlert,
  type DashboardThread,
  type InputTrace,
  type Logger,
  type OperationFailure,
  type ProviderMonth,
  type Readable,
  type SandboxProviderName,
  type StoragePorts,
  type ThreadKey,
  type ThreadRun,
} from '@learnn/shared'
import { channelRepositories, resolveRepository } from './repository.js'

export interface DashboardDeps {
  ports: StoragePorts
  /** The linked channels. */
  channels: { channelId: string; repo?: string | undefined }[]
  /** Where the thread's sandbox runs. */
  sandboxOf: (
    thread: ThreadKey,
  ) => SandboxProviderName | undefined | Promise<SandboxProviderName | undefined>
  /** Providers listed even without spend. */
  providers: string[]
  probes: Pick<ClientProbe, 'client' | 'check'>[]
  /** Epoch ms. */
  now: () => number
  logger?: Pick<Logger, 'warn'>
}

interface Viewer {
  orgAdmin: boolean
  /** The account's linked chat users. */
  users: ChatUser[]
}

/** Something a thread is doing. `at` is epoch ms, absent when the source has no time. */
interface Work {
  thread: ThreadKey
  state: DashboardThread['state']
  at?: number | undefined
}

type Sees = (thread: ThreadKey) => boolean

/** Older work belongs to a process that is gone; older failures are no longer news. */
const RECENT_MS = 24 * 60 * 60 * 1000

/** Also the budget job id of the thread. */
const threadId = ({ teamId, channelId, threadTs }: ThreadKey) =>
  `${teamId}/${channelId}/${threadTs}`

const available = <T>(value: T): Readable<T> => ({ available: true, value })

const usd = (micro: number) => micro / 1_000_000

async function viewerOf(
  { orgRoles, identityLinks }: StoragePorts['collaboration'],
  accountId: string,
): Promise<Viewer> {
  const [orgAdmin, links] = await Promise.all([
    orgRoles.isOrgAdmin(accountId),
    identityLinks.listLinks(),
  ])
  return { orgAdmin, users: links.filter(l => l.accountId === accountId).map(l => l.user) }
}

/** Org admins see every thread, others only those where they wrote to the bot. */
function visibility({ orgAdmin, users }: Viewer, traces: InputTrace[]): Sees {
  const isMine = (t: InputTrace) =>
    users.some(u => u.teamId === t.teamId && u.userId === t.authorId)
  const mine = new Set(traces.filter(isMine).map(threadId))
  return thread => orgAdmin || mine.has(threadId(thread))
}

/** Every read is isolated: a failed one is unavailable and takes down only the cards using it. */
async function readStores({ ports, logger }: DashboardDeps, at: Date) {
  const { session, connectors, execution, integrity, collaboration } = ports
  const isolated = async <T>(read: Promise<Readable<T>>): Promise<Readable<T>> => {
    try {
      return await read
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown'
      logger?.warn({ message }, 'dashboard read failed')
      return UNAVAILABLE
    }
  }
  const plain = <T>(read: Promise<T>) => isolated(read.then(available))
  const month = monthKey(at)
  const [traces, runs, checkpoints, failures, blocks, months, capAlerts, states] =
    await Promise.all([
      isolated(collaboration.reads.inputTraces()),
      isolated(session.threadRuns()),
      isolated(execution.runCheckpoints.active()),
      isolated(integrity.failuresSince(new Date(at.getTime() - RECENT_MS))),
      plain(session.activeBlocks(dayKey(at))),
      plain(session.providerMonths(month)),
      plain(session.capAlerts(month)),
      plain(connectors.state.list()),
    ])
  return { traces, runs, checkpoints, failures, blocks, months, capAlerts, states }
}

/** When the input last showed life. A Telegram message id is not a time. */
function inputTime({ channelId, eventTs, consumedAt }: InputTrace): number | undefined {
  const sentAt = isTelegramChat(channelId) ? NaN : Number(eventTs) * 1000
  const times = [sentAt, Date.parse(consumedAt ?? '')].filter(Number.isFinite)
  return times.length > 0 ? Math.max(...times) : undefined
}

function inputWork(trace: InputTrace): Work[] {
  if (trace.state === 'completed') return []
  const state = trace.state === 'consumed' ? 'running' : 'queued'
  return [{ thread: trace, state, at: inputTime(trace) }]
}

/** `conversation` is `team:channel:thread`. */
function checkpointWork({ conversation, startedAt }: ActiveRun): Work {
  const [teamId = '', channelId = '', threadTs = ''] = conversation.split(':')
  return { thread: { teamId, channelId, threadTs }, state: 'running', at: startedAt }
}

const limitOf = ({ scope }: ActiveBlock) => scope.slice(0, scope.indexOf(':'))

/** The thread of a `job` or `run` block, when known: its key starts with `<team>/<channel>/<thread>`. */
function blockedThread({ scope }: ActiveBlock, traces: InputTrace[]): ThreadKey | undefined {
  const job = scope
    .slice(scope.indexOf(':') + 1)
    .split('/')
    .slice(0, 3)
    .join('/')
  return traces.find(t => threadId(t) === job)
}

interface WorkReads {
  traces: InputTrace[]
  runs: ThreadRun[]
  checkpoints: ActiveRun[]
  blocks: readonly ActiveBlock[]
}

/** Weakest state first. */
function workOf({ traces, runs, checkpoints, blocks }: WorkReads): Work[] {
  const all: Work[] = [
    ...traces.flatMap(inputWork),
    ...runs.map(run => ({ thread: run, state: run.state, at: Date.parse(run.at) })),
    ...checkpoints.map(checkpointWork),
    ...blocks.flatMap(block => {
      const thread = blockedThread(block, traces)
      return thread ? [{ thread, state: 'blocked' as const }] : []
    }),
  ]
  return (['blocked', 'queued', 'running'] as const).flatMap(s => all.filter(w => w.state === s))
}

/** The repository the thread works on: its own, else its channel's default. */
async function repositoryOf({ ports, channels }: DashboardDeps, thread: ThreadKey) {
  const binding = channels.find(c => c.channelId === thread.channelId)
  const [defaults, saved] = await Promise.all([
    ports.config.getChannelDefaults(thread.channelId),
    ports.collaboration.threadSettings.getThreadSettings(thread),
  ])
  const found = resolveRepository(channelRepositories(binding, defaults), saved, '')
  return found.kind === 'use' ? found.repo : undefined
}

async function threadRows(
  deps: DashboardDeps,
  reads: WorkReads,
  sees: Sees,
): Promise<DashboardThread[]> {
  const work = workOf(reads)
  const lastActivity = new Map<string, number>()
  for (const { thread, at = 0 } of [
    ...reads.traces.map(t => ({ thread: t, at: inputTime(t) })),
    ...work,
  ])
    lastActivity.set(threadId(thread), Math.max(at, lastActivity.get(threadId(thread)) ?? 0))

  const since = deps.now() - RECENT_MS
  const live = work.filter(w => sees(w.thread) && (w.at === undefined || w.at >= since))
  // The last entry of a thread wins: its strongest state.
  const strongest = new Map(live.map(w => [threadId(w.thread), w]))
  const rows = [...strongest.values()]
    .map(w => ({ ...w, last: lastActivity.get(threadId(w.thread)) ?? 0 }))
    .sort((a, b) => b.last - a.last)
  return Promise.all(
    rows.map(async ({ thread, state, last }) => {
      const { channelId, threadTs } = thread
      const repo = await repositoryOf(deps, thread)
      const sandbox = repo && (await deps.sandboxOf(thread))
      return {
        channelId,
        threadTs,
        platform: channelPlatform(channelId),
        ...(repo && { repo }),
        ...(sandbox && { sandbox }),
        state,
        ...(last > 0 && { lastActivityAt: new Date(last).toISOString() }),
      }
    }),
  )
}

function costsOf(enabled: string[], months: readonly ProviderMonth[]) {
  const unspent = enabled.filter(p => !months.some(m => m.provider === p))
  return [...months, ...unspent.map(provider => ({ provider, used: 0, cap: undefined }))]
    .map(({ provider, used, cap }) => ({
      provider,
      usedUsd: usd(used),
      ...(cap !== undefined && { capUsd: usd(cap) }),
    }))
    .sort((a, b) => a.provider.localeCompare(b.provider))
}

/** A `month:<YYYY-MM>:<provider>` block means the cap is reached. */
function capsOf(alerts: readonly CapAlert[], blocks: readonly ActiveBlock[]): DashboardAlert[] {
  const reached = blocks
    .filter(b => limitOf(b) === 'month')
    .map(b => b.scope.split(':').slice(2).join(':'))
  return [...new Set([...alerts.map(a => a.provider), ...reached])].map(provider => {
    const alert = alerts.find(a => a.provider === provider)
    return {
      kind: 'cap',
      provider,
      reached: reached.includes(provider),
      ...(alert && { spentUsd: usd(alert.spentMicro), capUsd: usd(alert.capMicro) }),
    }
  })
}

const connectorsOf = (states: ConnectorState[]): DashboardAlert[] =>
  states
    .filter(s => s.status === 'unavailable')
    .map(({ connector, reason }) => ({ kind: 'connector', connector, ...(reason && { reason }) }))

interface AlertReads {
  traces: InputTrace[]
  blocks: readonly ActiveBlock[]
  failures: OperationFailure[]
  capAlerts: readonly CapAlert[]
  states: ConnectorState[]
}

function alertsOf(
  { traces, blocks, failures, capAlerts, states }: AlertReads,
  { orgAdmin }: Viewer,
  sees: Sees,
): DashboardAlert[] {
  /** The alert, naming its thread; nothing when the viewer may not know of it. */
  const threadBound = <A extends object>(alert: A, thread: ThreadKey | undefined) => {
    if (!thread) return orgAdmin ? [alert] : []
    const { channelId, threadTs } = thread
    return sees(thread) ? [{ ...alert, channelId, threadTs }] : []
  }
  const blocked = blocks.flatMap((block): DashboardAlert[] => {
    const limit = limitOf(block)
    if (limit === 'day' || limit === 'model') return [{ kind: 'blocked', limit }]
    if (limit !== 'run' && limit !== 'job') return []
    return threadBound({ kind: 'blocked' as const, limit }, blockedThread(block, traces))
  })
  // Connector writes are recorded under the event that asked for them.
  const byEvent = new Map(
    traces.map(t => [JSON.stringify([t.teamId, t.channelId, t.eventId]), t] as const),
  )
  const operations = failures.flatMap(({ runId, type, state, at }): DashboardAlert[] =>
    threadBound({ kind: 'operation' as const, type, state, at }, byEvent.get(runId)),
  )
  return [...capsOf(capAlerts, blocks), ...connectorsOf(states), ...blocked, ...operations]
}

/** Available only when every read is. */
function together<T extends object>(reads: { [K in keyof T]: Readable<T[K]> }): Readable<T> {
  const values: Partial<T> = {}
  for (const key in reads) {
    const read = reads[key]
    if (!read.available) return UNAVAILABLE
    values[key] = read.value
  }
  return available(values as T)
}

async function probe(probes: DashboardDeps['probes']): Promise<string[]> {
  const down = await Promise.all(
    probes.map(async p => ((await p.check().catch(() => false)) ? [] : [p.client])),
  )
  return down.flat()
}

/**
 * The dashboard as `accountId` may see it. A role or link read that fails rejects: the caller
 * must never fall back to a guessed role.
 */
export async function readDashboard(deps: DashboardDeps, accountId: string): Promise<Dashboard> {
  const viewer = await viewerOf(deps.ports.collaboration, accountId)
  const at = new Date(deps.now())
  const [reads, clientsDown] = await Promise.all([readStores(deps, at), probe(deps.probes)])
  const { traces, runs, checkpoints, failures, blocks, months, capAlerts, states } = reads
  const sees = visibility(viewer, traces.available ? traces.value : [])
  const work = together({ traces, runs, checkpoints, blocks })
  const alerts = together({ traces, blocks, failures, capAlerts, states })
  const storageDown = Object.values(reads).some(r => !r.available)
  const down = [...clientsDown, ...(storageDown ? ['storage'] : [])]
  return {
    status: {
      state: down.length > 0 ? 'degraded' : 'operational',
      clients: deps.probes.map(p => p.client),
      down,
    },
    work: {
      scope: viewer.orgAdmin ? 'all' : viewer.users.length > 0 ? 'own' : 'unlinked',
      threads: work.available
        ? await threadRows(deps, work.value, sees).then(available, () => UNAVAILABLE)
        : UNAVAILABLE,
    },
    costs: months.available
      ? available({ month: monthKey(at), providers: costsOf(deps.providers, months.value) })
      : UNAVAILABLE,
    alerts: alerts.available ? available(alertsOf(alerts.value, viewer, sees)) : UNAVAILABLE,
  }
}
