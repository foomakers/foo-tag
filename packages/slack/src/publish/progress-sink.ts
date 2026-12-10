import type { App } from '@slack/bolt'
import { toBlocks } from '../publish.js'

interface ProgressTarget {
  readonly channelId: string
  readonly threadTs: string
}

interface WarnLogger {
  warn(obj: object, msg: string): void
}

/**
 * Slack side of the coalesced progress message: `open` posts it once in the
 * thread and returns its `ts`; `update` edits that same message in place. Shapes
 * match collaboration's `ProgressSink` structurally — no Slack type crosses out.
 * An update to a deleted message is tolerated (logged, no crash).
 */
export class BoltProgressSink {
  constructor(
    private readonly app: App,
    private readonly logger?: WarnLogger,
  ) {}

  async open(target: ProgressTarget, text: string): Promise<string> {
    const res = await this.app.client.chat.postMessage({
      channel: target.channelId,
      thread_ts: target.threadTs,
      text,
      blocks: toBlocks(text),
    })
    if (res.ts === undefined) throw new Error('chat.postMessage returned no ts')
    return res.ts
  }

  async update(target: ProgressTarget, messageTs: string, text: string): Promise<void> {
    try {
      await this.app.client.chat.update({
        channel: target.channelId,
        ts: messageTs,
        text,
        blocks: toBlocks(text),
      })
    } catch (err) {
      this.logger?.warn({ err, messageTs }, 'progress update failed')
    }
  }
}
