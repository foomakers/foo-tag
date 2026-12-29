/**
 * Idle self-stop (ADR-012): after `idleMs` with no active run and an empty queue the instance
 * powers itself off, once. Any active run or kept sandbox resets the timer.
 */
export class IdleStop {
  private active = 0
  private idleSince: number
  private fired = false

  constructor(
    private readonly idleMs: number,
    private readonly shutdown: () => void | Promise<void>,
    private readonly now: () => number = Date.now,
  ) {
    this.idleSince = now()
  }

  /** True once the power-off was requested: no further work may be taken. */
  get hasFired(): boolean {
    return this.fired
  }

  begin(): void {
    this.active++
  }

  end(): void {
    this.active--
    this.idleSince = this.now()
  }

  /** Called once per poll cycle, with whether the queue returned work or a sandbox is kept. */
  tick(busy: boolean): void {
    if (this.active > 0 || busy) this.idleSince = this.now()
    else if (!this.fired && this.now() - this.idleSince >= this.idleMs) {
      this.fired = true
      void this.shutdown()
    }
  }
}

export const DEFAULT_IDLE_STOP_MINUTES = 5

export function idleStopMs(env: Record<string, string | undefined>): number {
  const minutes = Number(env['IDLE_STOP_MINUTES'] ?? DEFAULT_IDLE_STOP_MINUTES)
  return (Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_IDLE_STOP_MINUTES) * 60_000
}
