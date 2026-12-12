export type RunKind = 'skill' | 'coordinator'

export interface RunCounts {
  readonly skill: number
  readonly coordinator: number
}

/**
 * Authoritative count of active runs. The coordinator run is tracked on its own
 * counter so the skill-run cap never counts or blocks it. `begin` is
 * synchronous: a caller's check-then-begin cannot interleave with another.
 */
export class RunTracker {
  private skill = 0
  private coordinator = 0
  private coordinatorTail?: Promise<void>

  private publishSkillCount?: (active: number) => void
  private onPublishError: ((error: unknown) => void) | undefined

  /** Publish the current gauge on scheduler startup and on every skill-slot change. */
  onSkillCount(publish: (active: number) => void, onError?: (error: unknown) => void): void {
    this.publishSkillCount = publish
    this.onPublishError = onError
    this.syncSkillCount()
  }

  /** The status gauge is best effort. A retry always publishes the latest count. */
  syncSkillCount(): void {
    try {
      this.publishSkillCount?.(this.skill)
    } catch (error) {
      this.onPublishError?.(error)
    }
  }

  private change(kind: RunKind, delta: 1 | -1): void {
    if (kind === 'coordinator') this.coordinator += delta
    else {
      this.skill += delta
      this.syncSkillCount()
    }
  }

  /** Register an active run; the returned release is idempotent. */
  begin(kind: RunKind): () => void {
    this.change(kind, 1)
    let released = false
    return () => {
      if (released) return
      released = true
      this.change(kind, -1)
    }
  }

  /** One coordinator at a time, independent of the skill queue. */
  runCoordinator<T>(work: () => Promise<T>): Promise<T> {
    const execute = async () => {
      const release = this.begin('coordinator')
      try {
        return await work()
      } finally {
        release()
      }
    }
    const result = this.coordinatorTail ? this.coordinatorTail.then(execute) : execute()
    // A caller receives its own error without cancelling subsequent mentions.
    this.coordinatorTail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  counts(): RunCounts {
    return { skill: this.skill, coordinator: this.coordinator }
  }
}
