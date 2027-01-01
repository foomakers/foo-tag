import type { PersonalSubscriptionSessions } from '@learnn/session'
import type { StopTarget } from './stop.js'
import {
  channelPrompt,
  type PersonalChannelJournal,
  type ChannelTurn,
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
  deadline: number
}
const refusal = 'Personal subscription is unavailable. No paid fallback.'
const uncertain =
  'Personal session/workspace cleanup could not be confirmed. This channel is paused; do not retry until reviewed.'
export interface PersonalExecutionPort {
  execute(request: PersonalRequest): Promise<string>
  stop(target: StopTarget): Promise<void>
}
export class SharedPersonalRunner implements PersonalExecutionPort {
  private readonly active = new Map<string, Active>()
  private readonly tails = new Map<string, Promise<string>>()
  private closed = false
  constructor(private readonly deps: SharedPersonalDeps) {}
  private async current(request: PersonalRequest, deadline?: number) {
    try {
      const { personal } = request
      const now = (this.deps.now ?? Date.now)()
      if ((deadline ?? personal.until) <= now || (!deadline && personal.until - now > 5 * 60_000))
        return false
      return await this.deps.admit(request)
    } catch {
      return false
    }
  }
  execute(request: PersonalRequest) {
    const key = channelKey(request.teamId, request.personal.channelId)
    const previous = this.tails.get(key) ?? Promise.resolve('')
    const task = previous.catch(() => undefined).then(() => this.executeOne(request, key))
    this.tails.set(key, task)
    return task.finally(() => {
      if (this.tails.get(key) === task) this.tails.delete(key)
    })
  }
  private async executeOne(request: PersonalRequest, key: string) {
    const scope = scopeOf(request)
    if (this.closed || this.active.has(key) || !(await this.current(request))) return refusal
    const workspace = await this.deps.workspace(
      request.teamId,
      request.personal.channelId,
      request.personal.repo,
    )
    if (!workspace || !(await this.current(request))) return refusal
    const lease = await this.deps.journal.acquire(request, workspace).catch(() => undefined)
    if (!lease) return uncertain
    if (this.closed) {
      await lease.finish(true)
      return refusal
    }
    // Runner loop orders requests for the channel; durable lease also excludes another process.
    const active: Active = { request, scope, revoked: false, deadline: request.personal.until }
    this.active.set(key, active)
    let text = uncertain
    try {
      const result = await this.run(active, lease.history)
      await lease.finish(result.confirmed, result.turn)
      text = result.text
    } catch {
      await lease.finish(false).catch(() => undefined)
    } finally {
      this.active.delete(key)
    }
    return text
  }
  private async cancel(active: Active) {
    active.revoked = true
    return this.deps.sessions.disconnect(active.scope)
  }
  async stop(target: StopTarget) {
    const active = this.active.get(channelKey(target.teamId, target.channelId))
    // The normal thread stop only reaches the currently active personal run in that thread.
    if (active?.request.threadTs === target.threadTs) await this.cancel(active)
  }
  async shutdown() {
    this.closed = true
    await Promise.allSettled([...this.active.values()].map(active => this.cancel(active)))
  }
  private async allowed(active: Active) {
    return (
      !this.closed &&
      !active.revoked &&
      (await this.current(active.request, active.deadline)) &&
      !this.closed &&
      !active.revoked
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
    if (!(await this.allowed(active))) return { confirmed: true, text: refusal }
    const timer = this.monitor(active)
    try {
      return await this.drive(active, history)
    } finally {
      clearInterval(timer)
      await this.requireDisconnect(active.scope)
    }
  }
  private async drive(active: Active, history: readonly ChannelTurn[]) {
    const { request, scope } = active
    const connected = await this.deps.sessions.connect(scope)
    if (connected === 'cleanup-unconfirmed') return { confirmed: false, text: uncertain }
    if (connected !== 'connected' || !(await this.allowed(active)))
      return { confirmed: true, text: refusal }
    active.deadline = (this.deps.now ?? Date.now)() + 60 * 60_000
    let answer = ''
    const result = await this.deps.sessions.run(
      scope,
      channelPrompt(history, request.personal.prompt),
      text => {
        answer = text
      },
    )
    if (result === 'cleanup-unconfirmed') return { confirmed: false, text: uncertain }
    const completed = result === 'completed' && (await this.allowed(active))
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
