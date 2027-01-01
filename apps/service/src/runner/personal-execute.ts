import type { PersonalSubscriptionSessions } from '@learnn/session'
import type { StopTarget } from './stop.js'
import {
  channelPrompt,
  type PersonalChannelJournal,
  type ChannelTurn,
  type ChannelLease,
} from './personal-channel-journal.js'
import { channelKey, scopeOf, type PersonalRequest } from './personal-request.js'

interface SharedPersonalDeps {
  readonly journal: PersonalChannelJournal
  readonly sessions: PersonalSubscriptionSessions
  /** Trusted deployment admission independent of a user command. Absent or false means unavailable. */
  readonly admit: (request: PersonalRequest) => Promise<boolean>
  /** Channel only: member or provider never selects another workspace. */
  readonly workspace: (
    teamId: string,
    channelId: string,
    repo: string,
  ) => Promise<string | undefined>
  readonly now?: () => number
  readonly pollMs?: number
}
type Scope = ReturnType<typeof scopeOf>
interface Active {
  readonly request: PersonalRequest
  readonly scope: Scope
  revoked: boolean
  native: boolean
  deadline: number
  cancellation?: Promise<'disconnected' | 'cleanup-unconfirmed'>
}
const refusal = 'Personal subscription is unavailable. No paid fallback.'
export const personalCleanupUnconfirmed =
  'Personal session/workspace cleanup could not be confirmed. This channel is paused; do not retry until reviewed.'
export type PersonalStopTarget = StopTarget & { readonly runId?: string }
export interface PersonalExecutionPort {
  execute(request: PersonalRequest): Promise<string>
  stop(target: PersonalStopTarget): Promise<void>
}
export interface PersonalControllerPort extends PersonalExecutionPort {
  reserve(request: PersonalRequest): void
}
export class SharedPersonalRunner implements PersonalExecutionPort {
  private readonly pending = new Map<string, Active>()
  private readonly uncertain = new Map<string, PersonalRequest>()
  private readonly tails = new Map<string, Promise<string>>()
  private closed = false
  constructor(private readonly deps: SharedPersonalDeps) {}
  private async current(request: PersonalRequest, deadline: number) {
    try {
      if (deadline <= (this.deps.now ?? Date.now)()) return false
      return await this.deps.admit(request)
    } catch {
      return false
    }
  }
  execute(request: PersonalRequest) {
    if (this.closed || this.pending.has(request.id) || this.uncertain.has(request.id))
      return Promise.resolve(refusal)
    const active: Active = {
      request,
      scope: scopeOf(request),
      revoked: false,
      native: false,
      deadline: request.personal.until,
    }
    this.pending.set(request.id, active) // reserve before queue wait or admission I/O
    const key = channelKey(request.teamId, request.personal.channelId)
    const previous = this.tails.get(key) ?? Promise.resolve('')
    const task = previous.catch(() => undefined).then(() => this.executeOne(active))
    this.tails.set(key, task)
    return task.finally(() => {
      this.pending.delete(request.id)
      if (this.tails.get(key) === task) this.tails.delete(key)
    })
  }
  private async executeOne(active: Active) {
    const { request } = active
    if (
      active.deadline - (this.deps.now ?? Date.now)() > 5 * 60_000 ||
      !(await this.allowed(active))
    )
      return refusal
    const workspace = await this.deps.workspace(
      request.teamId,
      request.personal.channelId,
      request.personal.repo,
    )
    if (!workspace || !(await this.allowed(active))) return refusal
    const lease = await this.deps.journal.acquire(request, workspace).catch(() => undefined)
    if (!lease) return this.quarantine(request)
    if (this.closed || active.revoked) {
      try {
        await lease.finish(true)
        return refusal
      } catch {
        return this.quarantine(request)
      }
    }
    return this.runLease(active, lease)
  }
  private async runLease(active: Active, lease: ChannelLease) {
    const { request } = active
    let text = personalCleanupUnconfirmed
    try {
      const result = await this.run(active, lease.history)
      await lease.finish(result.confirmed, result.turn)
      text = result.confirmed ? result.text : this.quarantine(request)
    } catch {
      await lease.finish(false).catch(() => undefined)
      this.quarantine(request)
    }
    return text
  }
  private quarantine(request: PersonalRequest) {
    this.uncertain.set(request.id, request)
    return personalCleanupUnconfirmed
  }
  private cancel(active: Active) {
    active.revoked = true
    if (!active.native) return Promise.resolve('disconnected' as const)
    return (active.cancellation ??= this.deps.sessions.disconnect(active.scope))
  }
  async stop(target: PersonalStopTarget) {
    const matches = (request: PersonalRequest) =>
      request.teamId === target.teamId &&
      request.personal.channelId === target.channelId &&
      request.threadTs === target.threadTs &&
      (!target.runId || target.runId === request.id)
    const pending = [...this.pending.values()].filter(active => matches(active.request))
    const result = await Promise.all(pending.map(active => this.cancel(active)))
    if (result.includes('cleanup-unconfirmed') || [...this.uncertain.values()].some(matches))
      throw Error('Personal cleanup unconfirmed')
  }
  async shutdown() {
    this.closed = true
    await Promise.allSettled([...this.pending.values()].map(active => this.cancel(active)))
  }
  private sealed(active: Active) {
    return this.closed || active.revoked || active.deadline <= (this.deps.now ?? Date.now)()
  }
  private async allowed(active: Active) {
    return (
      !this.sealed(active) &&
      (await this.current(active.request, active.deadline)) &&
      !this.sealed(active)
    )
  }
  private async requireDisconnect(scope: Scope) {
    if ((await this.deps.sessions.disconnect(scope)) !== 'disconnected')
      throw Error('Personal cleanup unconfirmed')
  }
  private monitor(active: Active) {
    return setInterval(() => {
      void this.allowed(active).then(valid => {
        if (!valid) void this.cancel(active)
      })
    }, this.deps.pollMs ?? 2000).unref()
  }
  private async run(active: Active, history: readonly ChannelTurn[]) {
    if (!(await this.allowed(active)) || this.sealed(active))
      return { confirmed: true, text: refusal }
    const timer = this.monitor(active)
    try {
      return await this.drive(active, history)
    } finally {
      clearInterval(timer)
      await this.requireDisconnect(active.scope)
    }
  }
  private async drive(active: Active, history: readonly ChannelTurn[]) {
    const { scope } = active
    // Promise continuations may be interleaved after allowed() resolves. A final
    // synchronous seal check immediately precedes Session's synchronous reservation.
    if (this.sealed(active)) return { confirmed: true, text: refusal }
    active.native = true
    const connected = await this.deps.sessions.connect(scope)
    if (connected === 'cleanup-unconfirmed')
      return { confirmed: false, text: personalCleanupUnconfirmed }
    if (connected !== 'connected' || !(await this.allowed(active)) || this.sealed(active))
      return { confirmed: true, text: refusal }
    return this.executeTurn(active, history)
  }
  private async executeTurn(active: Active, history: readonly ChannelTurn[]) {
    const { request, scope } = active
    // No asynchronous handoff can occur between this seal check and run().
    if (this.sealed(active)) return { confirmed: true, text: refusal }
    active.deadline = (this.deps.now ?? Date.now)() + 60 * 60_000
    let answer = ''
    const result = await this.deps.sessions.run(
      scope,
      channelPrompt(history, request.personal.prompt),
      text => {
        answer = text
      },
    )
    if (result === 'cleanup-unconfirmed')
      return { confirmed: false, text: personalCleanupUnconfirmed }
    const completed = result === 'completed' && (await this.allowed(active)) && !this.sealed(active)
    const turn = {
      author: request.personal.userId,
      prompt: request.personal.prompt,
      answer: completed
        ? answer
        : 'Turn interrupted or failed; shared workspace changes may remain.',
      completed,
    }
    return {
      confirmed: true,
      text: completed ? answer.trim() || 'Personal turn completed.' : refusal,
      turn,
    }
  }
}
