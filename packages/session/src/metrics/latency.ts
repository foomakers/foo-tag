import type { Logger, PilotStore } from '@learnn/shared'

export type TimingKind = 'reaction' | 'progress' | 'ready'
export interface TimingSample {
  kind: TimingKind
  ms: number
}

export class SessionTimings {
  constructor(
    private readonly store: PilotStore,
    readonly now: () => number = Date.now,
    private readonly logger?: Logger,
  ) {}

  async capture(correlation: string, kind: TimingKind, startedMs: number): Promise<void> {
    const observedMs = this.now()
    if (!Number.isSafeInteger(startedMs) || startedMs <= 0 || observedMs < startedMs) return
    try {
      await this.store.captureTiming(correlation, kind, startedMs, observedMs)
    } catch {
      this.logger?.warn(
        { event: 'pilot.timing.unavailable', kind },
        'pilot timing could not be recorded',
      )
    }
  }
}

export function readTimings(store: PilotStore): Promise<TimingSample[]> {
  return store.timings()
}
