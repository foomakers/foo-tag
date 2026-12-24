/** All amounts are integer micro-dollars; tariffs are micro-dollars per token. */
export interface Tariff {
  readonly inputMicroPerToken: number
  readonly outputMicroPerToken: number
}

export type LimitScope = 'run' | 'job' | 'day'
export type Totals = Readonly<Record<LimitScope, number>>
export type Limits = Readonly<Partial<Record<LimitScope, number>>>

export type Verdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly binding: LimitScope | 'month' | 'tariff' }

/** (prompt + max output tokens) × tariff. `undefined` tariff or bad input ⇒ `undefined` (fail closed). */
export function worstCase(
  tariff: Tariff | undefined,
  promptTokens: number,
  maxOutputTokens: number,
): number | undefined {
  if (
    !tariff ||
    !Number.isSafeInteger(promptTokens) ||
    !Number.isSafeInteger(maxOutputTokens) ||
    promptTokens < 0 ||
    maxOutputTokens < 0
  ) {
    return undefined
  }
  const cost =
    promptTokens * tariff.inputMicroPerToken + maxOutputTokens * tariff.outputMicroPerToken
  return Number.isSafeInteger(cost) && cost >= 0 ? cost : undefined
}

/**
 * Allowed iff spent + worst-case ≤ every configured limit (equal is allowed,
 * one micro-dollar over blocks). The binding limit is the one with the least
 * remaining headroom; an unset limit (or provider cap) does not bind.
 */
export function withinLimits(
  worst: number | undefined,
  totals: Totals,
  limits: Limits,
  month?: { readonly spent: number; readonly cap: number | undefined },
): Verdict {
  if (worst === undefined) return { ok: false, binding: 'tariff' }
  const headrooms: [LimitScope | 'month', number][] = []
  for (const scope of ['run', 'job', 'day'] as const) {
    const limit = limits[scope]
    if (limit !== undefined) headrooms.push([scope, limit - totals[scope] - worst])
  }
  if (month?.cap !== undefined) headrooms.push(['month', month.cap - month.spent - worst])
  let binding: LimitScope | 'month' | undefined
  let tightest = Number.POSITIVE_INFINITY
  for (const [scope, headroom] of headrooms) {
    if (headroom < 0 && headroom < tightest) {
      tightest = headroom
      binding = scope
    }
  }
  return binding ? { ok: false, binding } : { ok: true }
}

const romeDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Rome',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** Calendar day (YYYY-MM-DD) of an instant in Europe/Rome — DST-safe via the platform tz database. */
export function dayKey(at: Date): string {
  return romeDay.format(at)
}

/** Month (YYYY-MM) of an instant in Europe/Rome. */
export function monthKey(at: Date): string {
  return dayKey(at).slice(0, 7)
}

/** Ledger key of a provider's spend in the Rome month of `at`. */
export function providerMonthKey(provider: string, at: Date): string {
  return `${monthKey(at)}:${provider}`
}

/** First day (YYYY-MM-01) of the Rome month after `at`. */
export function nextMonthStart(at: Date): string {
  const [year, month] = monthKey(at).split('-').map(Number) as [number, number]
  return month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`
}

export function monthCapReason(provider: string, at: Date): string {
  return `monthly cap for provider ${provider} would be exceeded, resets on ${nextMonthStart(at)} (Europe/Rome)`
}

/** Spend reached 80% of the cap (integer math only). */
export function capAlertDue(spentMicro: number, capMicro: number): boolean {
  return spentMicro * 5 >= capMicro * 4
}

/** Period a block belongs to: the month for `month:` scopes, else the day. */
export function blockPeriod(scope: string, day: string): string {
  return scope.startsWith('month:') ? day.slice(0, 7) : day
}
