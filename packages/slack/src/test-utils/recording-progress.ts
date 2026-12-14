import type { App } from '@slack/bolt'
import { BoltProgressSink } from '../publish/progress-sink.js'

export interface ProgressMessage {
  channel: string
  thread_ts?: string
  ts?: string
  text: string
  blocks: { text: { text: string } }[]
}

/** Exercise the real sink, recording attempts even when a test refuses a write. */
export function recordingProgress(
  overrides: {
    postMessage?: (message: ProgressMessage) => void | Promise<{ ts: string }>
    update?: (message: ProgressMessage) => void
  } = {},
) {
  const posts: ProgressMessage[] = []
  const updates: ProgressMessage[] = []
  const chat = {
    async postMessage(message: ProgressMessage) {
      posts.push(message)
      return overrides.postMessage?.(message) ?? { ts: '2.1' }
    },
    async update(message: ProgressMessage) {
      updates.push(message)
      return overrides.update?.(message)
    },
  }
  const progress = new BoltProgressSink({ client: { chat } } as unknown as App)
  return { progress, posts, updates }
}
