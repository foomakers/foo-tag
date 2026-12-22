export type DeadlineOutcome = 'finished' | 'too-long'

/** Room to stop the run and post the reply before the invocation is killed. */
export const DEADLINE_MARGIN_MS = 20_000

export const TOO_LONG_TEXT =
  'This run took too long and was stopped before the time limit. Long runs are not supported on this deployment yet — try a smaller request.'

/**
 * Runs `run` until `remainingMs - marginMs`. On timeout `onDeadline` (stop + reply) runs, the run is
 * abandoned (a late failure is ignored) and no continuation is scheduled: one invocation, one try.
 */
export async function withDeadline(o: {
  remainingMs: number
  marginMs?: number
  run: () => Promise<void>
  onDeadline: () => Promise<void>
}): Promise<DeadlineOutcome> {
  const budget = Math.max(0, o.remainingMs - (o.marginMs ?? DEADLINE_MARGIN_MS))
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<'too-long'>(resolve => {
    timer = setTimeout(() => resolve('too-long'), budget)
  })
  const running = o.run()
  try {
    const first = await Promise.race([running.then(() => 'finished' as const), expired])
    if (first === 'finished') return first
  } finally {
    clearTimeout(timer)
  }
  running.catch(() => {})
  await o.onDeadline().catch(() => {})
  return 'too-long'
}
