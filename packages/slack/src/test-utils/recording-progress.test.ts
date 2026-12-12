import { expect, it } from 'vitest'
import { recordingProgress } from './recording-progress.js'

it('records the thread post and a refused edit at its returned timestamp', async () => {
  const { progress, posts, updates } = recordingProgress({
    postMessage: async () => ({ ts: '9.1' }),
    update() {
      throw new Error('edit refused')
    },
  })
  const target = { channelId: 'C1', threadTs: '1.1' }
  const ts = await progress.open(target, 'starting')
  await expect(progress.update(target, ts, 'working')).rejects.toThrow('edit refused')
  expect(posts).toMatchObject([{ channel: 'C1', thread_ts: '1.1', text: 'starting' }])
  expect(updates).toMatchObject([{ channel: 'C1', ts: '9.1', text: 'working' }])
})
