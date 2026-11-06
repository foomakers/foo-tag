import type { ResultMessage, SlackResultPublisher } from '@learnn/slack'

/**
 * A fake implementing the real {@link SlackResultPublisher} interface (ADR-001,
 * no `vi.mock`). Records every message so a test can assert how many were posted
 * and with which attachments. Optionally fails the next upload to drive AC-4.
 */
export class FakeResultPublisher implements SlackResultPublisher {
  readonly published: ResultMessage[] = []
  private failWith: string | null = null

  /** Arm the next `publishResult` call to throw, simulating an upload failure. */
  failNextUpload(reason: string): void {
    this.failWith = reason
  }

  async publishResult(message: ResultMessage): Promise<void> {
    if (this.failWith !== null) {
      const reason = this.failWith
      this.failWith = null
      throw new Error(reason)
    }
    this.published.push(message)
  }
}
