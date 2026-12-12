import { expect, it } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import type { SlackPublisher } from '@learnn/slack'
import { startSkillAdmission, type SkillJob } from '../skills/dispatch.js'
import { FakeSkillExecutor, RecordingPublisher, recordingLogger } from '../test-utils/index.js'

function waiting(...refs: string[]) {
  const db = openTestDb()
  for (const ref of refs) {
    const job: SkillJob = {
      channelId: 'C1',
      threadTs: ref,
      repo: 'o/r',
      skill: 'refine',
      input: ref,
      grants: { connectors: [], levels: [] },
    }
    db.prepare('INSERT INTO queued_jobs (job_ref, payload) VALUES (?, ?)').run(
      ref,
      JSON.stringify(job),
    )
  }
  return {
    db,
    limits: { minDiskBytes: 0, minMemoryBytes: 0 },
    logger: recordingLogger().logger,
    executor: new FakeSkillExecutor(),
    botName: 'tagbot',
  }
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

it('r1-3 hands off B then C even while Slack holds the first start notice', async () => {
  const deps = waiting('B', 'C')
  const slack = new RecordingPublisher()
  const ack = Promise.withResolvers<void>()
  const publisher: SlackPublisher = {
    async publishInThread(reply) {
      if (reply.threadTs === 'B' && reply.text.includes('started')) await ack.promise
      await slack.publishInThread(reply)
    },
  }
  try {
    const admission = startSkillAdmission({ ...deps, publisher })
    await tick()
    expect(deps.executor.invocations.map(i => i.input)).toEqual(['B', 'C'])
    expect(admission.queuedCount()).toBe(0)
    expect(slack.replies.map(r => r.threadTs)).toEqual(['C', 'C'])
    // A restart while B is waiting on Slack must not replay either invocation.
    startSkillAdmission({ ...deps, publisher })
    await tick()
    expect(deps.executor.invocations).toHaveLength(2)
  } finally {
    ack.resolve()
    await tick()
    deps.db.close()
  }
  const b = slack.replies.filter(r => r.threadTs === 'B')
  expect(b[0]?.text).toContain('started')
  expect(b[1]?.text).toContain('with: B')
})

it('r1-3 a failed notice neither drops the job nor frees a live slot early', async () => {
  const deps = waiting('B', 'C', 'D', 'E', 'F')
  const finish = Promise.withResolvers<void>()
  const replies: string[] = []
  const starts: string[] = []
  try {
    const admission = startSkillAdmission({
      ...deps,
      executor: {
        async run(invocation) {
          starts.push(invocation.input)
          await finish.promise
          return deps.executor.run(invocation)
        },
      },
      publisher: {
        async publishInThread(reply) {
          if (reply.text.includes('started')) throw new Error('Slack unavailable')
          replies.push(reply.threadTs)
        },
      },
    })
    await tick()
    expect(starts).toEqual(['B', 'C', 'D', 'E'])
    expect(admission.queuedRefs()).toEqual(['F'])
  } finally {
    finish.resolve()
    await tick()
    deps.db.close()
  }
  expect(replies.sort()).toEqual(['B', 'C', 'D', 'E', 'F'])
})
