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

  private publishSkillCount?: (active: number) => void

  /** Publish the current gauge on scheduler startup and on every skill-slot change. */
  onSkillCount(publish: (active: number) => void): void {
    publish(this.skill)
    this.publishSkillCount = publish
  }

  private setSkillCount(active: number): void {
    this.publishSkillCount?.(active)
    this.skill = active
  }

  /** Register an active run; the returned release is idempotent. */
  begin(kind: RunKind): () => void {
    if (kind === 'skill') this.setSkillCount(this.skill + 1)
    else this.coordinator += 1
    let released = false
    return () => {
      if (released) return
      if (kind === 'skill') this.setSkillCount(this.skill - 1)
      else this.coordinator -= 1
      released = true
    }
  }

  counts(): RunCounts {
    return { skill: this.skill, coordinator: this.coordinator }
  }
}
