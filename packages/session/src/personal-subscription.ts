import {
  verifiedPersonalMember,
  type PersonalMember,
  type PersonalMemberStores,
} from '@learnn/collaboration'

export interface PersonalSubscriptionScope extends PersonalMember {
  readonly provider: 'claude-code' | 'codex'
  readonly runId: string
}

/** A private, ephemeral provider run. Secrets remain behind the Execution port. */
export interface PersonalSubscriptionLogin {
  readonly expiresAt: number
  run(prompt: string, signal: AbortSignal, answer?: (text: string) => void): Promise<boolean>
  disconnect(): Promise<boolean>
}

/** Only trusted composition may register a driver after deployment approval and isolation review. */
export interface PersonalSubscriptionDriver {
  signIn(
    scope: PersonalSubscriptionScope,
    signal: AbortSignal,
  ): Promise<PersonalSubscriptionLogin | undefined>
}

type DriverMap = Readonly<
  Partial<Record<PersonalSubscriptionScope['provider'], PersonalSubscriptionDriver>>
>
type ConnectResult = 'connected' | 'sign-in-required' | 'unavailable' | 'cleanup-unconfirmed'
type RunResult = 'completed' | 'sign-in-required' | 'unavailable' | 'cleanup-unconfirmed'
type DisconnectResult = 'disconnected' | 'cleanup-unconfirmed'

interface Attempt {
  readonly providerOwner: string
  readonly abort: AbortController
  readonly opened: Promise<PersonalSubscriptionLogin | undefined>
  timer?: ReturnType<typeof setTimeout>
  generation?: number
  started?: true
  closing?: Promise<DisconnectResult>
}

const maximumPendingMs = 5 * 60_000
const maximumSessionMs = 60 * 60_000

function scopeKey({ user, channelId, accountId, provider, runId }: PersonalSubscriptionScope) {
  return JSON.stringify([user.teamId, user.userId, channelId, accountId, provider, runId])
}

function providerOwnerKey({
  user,
  provider,
}: Pick<PersonalSubscriptionScope, 'user' | 'provider'>) {
  return JSON.stringify([user.teamId, user.userId, provider])
}

export class PersonalSubscriptionSessions {
  private readonly attempts = new Map<string, Attempt>()
  private readonly revocations = new Map<string, Promise<DisconnectResult>>()

  constructor(
    private readonly stores: PersonalMemberStores,
    private readonly drivers: DriverMap = {},
    private readonly now: () => number = Date.now,
  ) {}

  async connect(request: PersonalSubscriptionScope): Promise<ConnectResult> {
    const scope = { ...request, user: { ...request.user } }
    const driver = this.drivers[scope.provider]
    if (!driver || !Object.hasOwn(this.drivers, scope.provider)) return 'unavailable'
    const key = scopeKey(scope)
    const providerOwner = providerOwnerKey(scope)
    if (this.revocations.has(providerOwner) || this.attempts.has(key)) return 'unavailable'
    const abort = new AbortController()
    const generation = verifiedPersonalMember(this.stores, scope)
    const opened = generation.then(value =>
      value === undefined || abort.signal.aborted ? undefined : driver.signIn(scope, abort.signal),
    )
    const attempt = { abort, opened, providerOwner } satisfies Attempt
    this.attempts.set(key, attempt)
    this.expire(key, attempt, maximumPendingMs)
    try {
      if (await this.admit(scope, attempt, await opened, await generation)) return 'connected'
    } catch {
      // Provider and user diagnostics stay in the private domain.
    }
    return (await this.release(key, attempt)) === 'disconnected'
      ? 'sign-in-required'
      : 'cleanup-unconfirmed'
  }

  async run(
    request: PersonalSubscriptionScope,
    prompt: string,
    onAnswer?: (text: string) => void,
  ): Promise<RunResult> {
    const scope = { ...request, user: { ...request.user } }
    const key = scopeKey(scope)
    const attempt = this.attempts.get(key)
    if (
      !attempt ||
      attempt.started ||
      attempt.generation === undefined ||
      attempt.abort.signal.aborted ||
      this.revocations.has(attempt.providerOwner)
    )
      return 'sign-in-required'
    attempt.started = true

    let answer: string | undefined
    const result = await this.runBound(scope, attempt, prompt, text => {
      answer = text
    }).catch(() => 'unavailable' as const)
    if ((await this.release(key, attempt)) !== 'disconnected') return 'cleanup-unconfirmed'
    if (result === 'completed' && answer !== undefined) onAnswer?.(answer)
    return result
  }

  disconnect(scope: PersonalSubscriptionScope): Promise<DisconnectResult> {
    const key = scopeKey(scope)
    const attempt = this.attempts.get(key)
    return attempt ? this.release(key, attempt) : Promise.resolve('disconnected')
  }

  /** Called only from a verified member's provider-disconnect path. Invalidate every run. */
  revokeProvider(
    scope: Pick<PersonalSubscriptionScope, 'user' | 'provider'>,
  ): Promise<DisconnectResult> {
    const owner = providerOwnerKey(scope)
    const pending = this.revocations.get(owner)
    if (pending) return pending
    let resolve!: (result: DisconnectResult) => void
    const completion = new Promise<DisconnectResult>(finish => {
      resolve = finish
    })
    this.revocations.set(owner, completion)
    const releases = [...this.attempts.entries()]
      .filter(([, attempt]) => attempt.providerOwner === owner)
      .map(([key, attempt]) => this.release(key, attempt))
    void Promise.all(releases).then(results => {
      if (results.every(result => result === 'disconnected')) {
        this.revocations.delete(owner)
        resolve('disconnected')
      } else {
        // Prevent a new grant for this member/provider while old custody is unconfirmed.
        resolve('cleanup-unconfirmed')
      }
    })
    return completion
  }

  private async admit(
    scope: PersonalSubscriptionScope,
    attempt: Attempt,
    login: PersonalSubscriptionLogin | undefined,
    generation: number | undefined,
  ) {
    if (!login) return false
    const current = await verifiedPersonalMember(this.stores, scope)
    const left = login.expiresAt - this.now()
    if (
      generation === undefined ||
      generation !== current ||
      !Number.isFinite(left) ||
      left <= 0 ||
      attempt.abort.signal.aborted
    )
      return false
    attempt.generation = generation
    this.expire(scopeKey(scope), attempt, Math.min(left, maximumSessionMs))
    return true
  }

  private async runBound(
    scope: PersonalSubscriptionScope,
    attempt: Attempt,
    prompt: string,
    answer: (text: string) => void,
  ): Promise<RunResult> {
    const { signal } = attempt.abort
    const login = await attempt.opened
    const generation = await verifiedPersonalMember(this.stores, scope)
    if (
      !login ||
      generation !== attempt.generation ||
      login.expiresAt <= this.now() ||
      signal.aborted
    )
      return 'sign-in-required'
    const completed = await login.run(prompt, signal, answer)
    const current = await verifiedPersonalMember(this.stores, scope)
    return completed &&
      !signal.aborted &&
      this.now() < login.expiresAt &&
      current === attempt.generation
      ? 'completed'
      : 'unavailable'
  }

  private expire(key: string, attempt: Attempt, delay: number) {
    clearTimeout(attempt.timer)
    attempt.timer = setTimeout(() => void this.release(key, attempt), delay).unref()
  }

  private quarantine(attempt: Attempt): DisconnectResult {
    const owner = attempt.providerOwner
    if (!this.revocations.has(owner))
      this.revocations.set(owner, Promise.resolve('cleanup-unconfirmed'))
    for (const [key, sibling] of this.attempts) {
      if (sibling !== attempt && sibling.providerOwner === owner) void this.release(key, sibling)
    }
    return 'cleanup-unconfirmed'
  }

  private release(key: string, attempt: Attempt): Promise<DisconnectResult> {
    if (attempt.closing) return attempt.closing
    clearTimeout(attempt.timer)
    attempt.closing = (async () => {
      try {
        const login = await attempt.opened
        if (login && !(await login.disconnect())) return this.quarantine(attempt)
      } catch {
        // An adapter may refuse to confirm credential cleanup.
        return this.quarantine(attempt)
      }
      this.attempts.delete(key)
      return 'disconnected'
    })()
    attempt.abort.abort()
    return attempt.closing
  }
}
