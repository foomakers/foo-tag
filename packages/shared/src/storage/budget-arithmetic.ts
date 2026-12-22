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
  | { readonly ok: false; readonly binding: LimitScope | 'tariff' }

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
 * remaining headroom; an unset limit does not bind.
 */
export function withinLimits(worst: number | undefined, totals: Totals, limits: Limits): Verdict {
  if (worst === undefined) return { ok: false, binding: 'tariff' }
  let binding: LimitScope | undefined
  let tightest = Number.POSITIVE_INFINITY
  for (const scope of ['run', 'job', 'day'] as const) {
    const limit = limits[scope]
    if (limit === undefined) continue
    const headroom = limit - totals[scope] - worst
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
