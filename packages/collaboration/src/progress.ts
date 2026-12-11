/** The thread a progress message belongs to. */
export interface ProgressTarget {
  readonly channelId: string
  readonly threadTs: string
}

/**
 * The ONE coalesced progress message in a thread: `open` posts it once and
 * returns its anchor id; `update` edits that same message in place. A sink never
 * posts a second message for the same run (AC-3).
 */
export interface ProgressSink {
  open(target: ProgressTarget, text: string): Promise<string>
  update(
    target: ProgressTarget,
    messageTs: string,
    text: string,
    onDeleted?: () => void,
  ): Promise<void>
}

/**
 * Coalesces an agent's streamed output into a single thread message (AC-2, AC-3):
 * the first write opens the message, every later write edits it in place — never
 * one message per chunk. `note` appends a terminal/standalone notice (completion
 * or an error) to the same coalesced message (edge cases).
 */
export class CoalescedProgress {
  private messageTs: string | undefined
  private body = ''
  private deleted = false

  constructor(
    private readonly sink: ProgressSink,
    private readonly target: ProgressTarget,
  ) {}

  /** Append a streamed output chunk and re-render the coalesced message. */
  async append(chunk: string): Promise<void> {
    await this.replace(this.body + chunk)
  }

  /** Publish the verified result in the same message, even if it differs from the stream. */
  async replace(text: string): Promise<boolean> {
    this.body = text
    await this.render(text)
    return !this.deleted
  }

  /** Render a notice into the coalesced message, after any output so far. */
  async note(text: string): Promise<void> {
    await this.render(this.body.length > 0 ? `${this.body}\n\n${text}` : text)
  }

  private async render(text: string): Promise<void> {
    if (this.deleted) return
    if (this.messageTs === undefined) this.messageTs = await this.sink.open(this.target, text)
    else
      await this.sink.update(this.target, this.messageTs, text, () => {
        this.deleted = true
      })
  }
}
