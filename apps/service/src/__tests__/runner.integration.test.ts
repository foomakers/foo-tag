import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import { jobKey, SandboxSkillExecutor } from '@learnn/session'
import { recordingLogger } from '@learnn/session/test-utils'
import { boundChannel, FakeConversationPublisher, makeTestConfig } from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'
import { claimRun } from '../runner/claim.js'
import { executeRequest, stopRun, type ExecuteDeps } from '../runner/execute.js'
import { runLoop } from '../runner/loop.js'
import { IdleStop } from '../runner/idle.js'
import { InMemoryRunQueue } from '../runner/queue.js'
import type { RunRequest } from '../runner/request.js'
import { dynamoStopStore, pollStops } from '../runner/stop.js'

const config = makeTestConfig()
const { channelId } = boundChannel(config)
const request = (id: string): RunRequest => ({
  id,
  teamId: 'T1',
  threadTs: '1.1',
  invocation: {
    channelId,
    repo: boundChannel(config).repo,
    skill: 'refine',
    input: 'go',
    grants: { connectors: [], levels: [] },
  },
})
const until = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i++) await new Promise(r => setTimeout(r, 10))
  expect(done()).toBe(true)
}

describe.skipIf(!testEndpoint())('runner on DynamoDB Local', () => {
  let drop: () => Promise<void>
  let publisher: FakeConversationPublisher
  let fake: InMemoryFakeSandboxProvider
  let deps: ExecuteDeps
  let ports: ReturnType<typeof createStoragePorts>
  let table: Awaited<ReturnType<typeof openTestTable>>['table']

  beforeEach(async () => {
    const t = await openTestTable()
    drop = t.drop
    table = t.table
    ports = createStoragePorts(table)
    publisher = new FakeConversationPublisher()
    fake = new InMemoryFakeSandboxProvider()
    const chat = { publisher, progress: recordingProgress().progress }
    const runtime = {
      skills: { runnable: [], errors: [] },
      executor: new SandboxSkillExecutor(fake),
    }
    const core = await compose(config, recordingLogger().logger, routeChat({ slack: chat }), {
      storage: () => ({ ports, dataDir: '/tmp' }),
      runtime: () => runtime,
      recovery: false,
    })
    const { jobControl } = core
    deps = {
      runtimeFor: () => runtime,
      scope: {
        jobs: jobControl.jobs,
        pending: jobControl.pending,
        execution: jobControl.execution,
      },
      provider: fake,
      publisher,
      botName: config.channel.botName,
    }
  })

  afterEach(async () => {
    await drop()
  })

  it('posts the result of a run in the thread (AC3)', async () => {
    const run = executeRequest(deps, request('r1'))
    await until(() => fake.startedChannels.length === 1)
    await new Promise(r => setTimeout(r, 100)) // the startup input is delivered
    await fake.complete('fake-job-1')
    await run
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]).toMatchObject({ channelId, threadTs: '1.1' })
    expect(publisher.replies[0]?.text).toContain('echo: go')
  })

  it('a recorded stop reaches the container and ends the run silently (AC4)', async () => {
    const stops = dynamoStopStore(table)
    const r = request('r2')
    const target = { teamId: 'T1', channelId, threadTs: r.threadTs }
    const run = executeRequest(deps, r)
    await until(() => deps.scope.jobs.get(jobKey(target))?.jobId !== undefined)
    await stops.request({ ...target, teamId: 'T2' })
    await pollStops(stops, other => stopRun(deps, other))
    await expect(fake.result('fake-job-1')).rejects.toThrow('has no result yet')
    await stops.request(target)
    await pollStops(stops, target => stopRun(deps, target))
    await run
    expect(publisher.replies).toEqual([])
    expect(await stops.pending()).toEqual([])
  })

  it('serves a queued request once through the loop, claimed on DynamoDB (ADR-004)', async () => {
    const queue = new InMemoryRunQueue()
    const abort = new AbortController()
    await queue.send(request('r3'))
    await queue.send(request('r3'))
    const loop = runLoop({
      queue,
      claim: r => claimRun(ports.integrity, r),
      execute: r => executeRequest(deps, r),
      stops: dynamoStopStore(table),
      stopRun: target => stopRun(deps, target),
      idle: new IdleStop(60_000, () => {}),
      signal: abort.signal,
      sleep: () => new Promise(r => setTimeout(r, 5)),
    })
    await until(() => fake.startedChannels.length === 1)
    await new Promise(r => setTimeout(r, 100))
    await fake.complete('fake-job-1')
    await until(() => queue.size === 0)
    abort.abort()
    await loop
    expect(fake.startedChannels).toHaveLength(1)
    expect(publisher.replies).toHaveLength(1)
  })
})
