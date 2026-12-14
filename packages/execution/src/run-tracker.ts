export type RunKind = 'skill' | 'coordinator'

/** Sandbox runs share one budget: skill runs plus conversation sandboxes. */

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
  private conversation = 0
  private readonly freed: (() => void)[] = []
  private readonly conversationFreed: (() => void)[] = []
  private coordinatorTail?: Promise<void>

  private publishSkillCount?: (active: number) => void
  private onPublishError: ((error: unknown) => void) | undefined

  /** Publish active sandboxes (skill + conversation) on startup and on every slot change. */
  onSkillCount(publish: (active: number) => void, onError?: (error: unknown) => void): void {
    this.publishSkillCount = publish
    this.onPublishError = onError
    this.syncSkillCount()
  }

  /** The status gauge is best effort. A retry always publishes the latest count. */
  syncSkillCount(): void {
    try {
      this.publishSkillCount?.(this.sandboxes())
    } catch (error) {
      this.onPublishError?.(error)
    }
  }

  /** Notified after a skill or conversation sandbox slot is released. */
  onSlotFreed(listener: () => void): void {
    this.freed.push(listener)
  }

  /** Notified after a conversation sandbox slot is released (skill releases drain themselves). */
  onConversationFreed(listener: () => void): void {
    this.conversationFreed.push(listener)
  }

  /** Sandboxes in use, whatever started them. */
  sandboxes(): number {
    return this.skill + this.conversation
  }

  /** Take a conversation sandbox slot; the release is idempotent. */
  beginConversation(): () => void {
    this.conversation++
    this.syncSkillCount()
    let released = false
    return () => {
      if (released) return
      released = true
      this.conversation--
      this.syncSkillCount()
      for (const notify of this.conversationFreed) notify()
      for (const notify of this.freed) notify()
    }
  }

  private change(kind: RunKind, delta: 1 | -1): void {
    if (kind === 'coordinator') this.coordinator += delta
    else {
      this.skill += delta
      this.syncSkillCount()
      if (delta < 0) for (const notify of this.freed) notify()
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
