import type { RunTracker } from '@learnn/execution'
import { SKILL_RUN_CAP } from './admission.js'

/** Conversation sandboxes draw on the tracker's budget shared with skill runs (PRD §8). FIFO. */
export class SandboxQueue {
  private readonly waiting: ((release: () => void) => void)[] = []

  constructor(
    private readonly tracker: RunTracker,
    private readonly cap = SKILL_RUN_CAP,
  ) {
    tracker.onSlotFreed(() => this.wake())
  }

  // The slot is taken before the waiter resumes, so one release never wakes two.
  private wake(): void {
    while (this.waiting.length && this.tracker.sandboxes() < this.cap) {
      this.waiting.shift()?.(this.tracker.beginConversation())
    }
  }

  async run(work: () => Promise<void>): Promise<void> {
    const release =
      this.waiting.length || this.tracker.sandboxes() >= this.cap
        ? await new Promise<() => void>(resolve => this.waiting.push(resolve))
        : this.tracker.beginConversation()
    try {
      await work()
    } finally {
      release()
    }
  }
}
