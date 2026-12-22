import type { App } from '@slack/bolt'
import { describe, expect, it } from 'vitest'
import { mention, untrusted } from '@learnn/shared'
import { BoltSlackPublisher } from '../transport.js'
import { BoltSlackResultPublisher } from '../publish/result-publisher.js'
import { BoltProgressSink } from '../publish/progress-sink.js'

const marked = `hi ${mention('U1')} ${untrusted('<!channel>')}`
const slack = 'hi <@U1> &lt;!channel&gt;'

function recording() {
  const calls: Record<string, unknown>[] = []
  const record = async (args: Record<string, unknown>) => (calls.push(args), { ts: '1.1' })
  const chat = { postMessage: record, update: record, postEphemeral: record }
  const app = { client: { chat, files: { uploadV2: record } } } as unknown as App
  return { app, calls }
}

describe('every Slack posting path renders core markers once (F2)', () => {
  it('thread reply and broadcast: text and blocks', async () => {
    const { app, calls } = recording()
    const publisher = new BoltSlackPublisher(app)
    await publisher.publishInThread({ channelId: 'C', threadTs: '1', text: marked })
    await publisher.publishInThread({
      channelId: 'C',
      threadTs: '1',
      text: marked,
      broadcast: true,
    })
    expect(calls[0]).toMatchObject({
      text: slack,
      blocks: [{ text: { type: 'mrkdwn', text: slack } }],
    })
    expect(calls[1]).toMatchObject({ text: slack })
  })

  it('question, resolution and ephemeral', async () => {
    const { app, calls } = recording()
    const publisher = new BoltSlackPublisher(app)
    await publisher.postQuestion({
      channelId: 'C',
      threadTs: '1',
      questionId: 1,
      prompt: marked,
      options: [untrusted('a<b')],
    })
    await publisher.resolveQuestion('C', '1.1', marked, untrusted('a<b'))
    await publisher.postEphemeral('C', 'U', '1', marked)
    expect(calls[0]).toMatchObject({
      text: slack,
      blocks: [{ text: { text: slack } }, { elements: [{ text: { text: 'a<b' } }] }],
    })
    expect(calls[1]).toMatchObject({
      text: `${slack} Answered: a&lt;b`,
      blocks: [{ text: { text: slack } }, { text: { text: 'Answered: a&lt;b' } }],
    })
    expect(calls[2]).toMatchObject({ text: slack })
  })

  it('final result and progress sink', async () => {
    const { app, calls } = recording()
    await new BoltSlackResultPublisher(app).publishResult({
      channelId: 'C',
      threadTs: '1',
      text: marked,
      files: [],
    })
    await new BoltProgressSink(app).open({ channelId: 'C', threadTs: '1' }, untrusted('a<b'))
    expect(calls[0]).toMatchObject({ text: slack, blocks: [{ text: { text: slack } }] })
    expect(calls[1]).toMatchObject({ text: 'a&lt;b', blocks: [{ text: { text: 'a&lt;b' } }] })
  })
})
