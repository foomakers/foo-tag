import type { ResultMessage, SlackResultPublisher } from '@learnn/slack'

/**
 * A fake implementing the real {@link SlackResultPublisher} interface (ADR-001,
 * no `vi.mock`). Records every message so a test can assert how many were posted
 * and with which attachments. Optionally fails the next upload to drive AC-4.
 */
export class FakeResultPublisher implements SlackResultPublisher {
  readonly published: ResultMessage[] = []
  private failWith: string | null = null
  private failAfterPost = false

  /** Arm the next `publishResult` call to throw, simulating an upload failure. */
  failNextUpload(reason: string): void {
    this.failWith = reason
    this.failAfterPost = false
  }

  /**
   * Arm the next `publishResult` to record the message (the post succeeded) and
   * THEN throw, modelling the real BoltSlackResultPublisher whose
   * `files.uploadV2` fails after `chat.postMessage` has already posted. The
   * thrown error carries `posted: true` so a coordinator can tell this apart
   * from a post that never happened (atomic {@link failNextUpload}).
   */
  failNextUploadAfterPost(reason: string): void {
    this.failWith = reason
    this.failAfterPost = true
  }

  async publishResult(message: ResultMessage): Promise<void> {
    if (this.failWith !== null) {
      const reason = this.failWith
      const afterPost = this.failAfterPost
      this.failWith = null
      this.failAfterPost = false
      if (afterPost) {
        this.published.push(message)
        throw Object.assign(new Error(reason), { posted: true })
      }
      throw new Error(reason)
    }
    this.published.push(message)
  }
}
