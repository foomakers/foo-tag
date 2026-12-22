import type { Logger, PilotStore } from '@learnn/shared'

export class PilotActivity {
  constructor(
    private readonly store: PilotStore,
    private readonly logger?: Logger,
  ) {}

  completeJob(jobId: string): Promise<void> {
    return this.record(() => this.store.completeJob(jobId))
  }

  useSkill(repo: string, skill: string): Promise<void> {
    return this.record(() => this.store.useSkill(repo, skill))
  }

  mention(eventId: string): Promise<void> {
    return this.record(() => this.store.mention(eventId))
  }

  answered(eventId: string): Promise<void> {
    return this.record(() => this.store.answered(eventId))
  }

  private async record(write: () => Promise<void>): Promise<void> {
    try {
      await write()
    } catch {
      this.logger?.warn(
        { event: 'pilot.activity.unavailable' },
        'pilot activity could not be recorded',
      )
    }
  }
}

export function readPilotActivity(store: PilotStore) {
  return store.pilotCounts()
}
