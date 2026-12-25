import { expect, it } from 'vitest'
import { makeChannelMessage } from '@learnn/shared/test-utils'
import type { QueueEnvelope } from '../queue.js'
import { requeue } from '../worker.js'

it('a confirmed request is queued in its conversation, for an invocation of its own', async () => {
  const sent: QueueEnvelope[] = []
  const message = makeChannelMessage({
    ...{ teamId: 'T1', channelId: 'C1', threadTs: '1.0' },
    ...{ eventId: 'Ev:confirmed', repositoryConfirmed: true },
  })
  await requeue({ send: async envelope => void sent.push(envelope) })(message)
  expect(sent).toEqual([
    {
      message: { kind: 'message', source: 'app_mention', message },
      groupId: 'T1:C1:1.0',
      deduplicationId: 'Ev:confirmed',
    },
  ])
})
