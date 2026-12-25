import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import { jobKey, SandboxSkillExecutor } from '@learnn/session'
import { recordingLogger } from '@learnn/session/test-utils'
import { boundChannel, FakeConversationPublisher, makeTestConfig } from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'
import { repositoriesReader } from '../repositories.js'
import { claimRun } from '../runner/claim.js'
import { executeRequest, stopRun, type ExecuteDeps } from '../runner/execute.js'
import { runLoop } from '../runner/loop.js'
import { IdleStop } from '../runner/idle.js'
import { InMemoryRunQueue } from '../runner/queue.js'
import type { RunRequest } from '../runner/request.js'
import { dynamoStopStore, pollStops } from '../runner/stop.js'

const config = makeTestConfig()
const { channelId } = boundChannel(config)
const stopTarget = { teamId: 'T1', channelId, threadTs: '1.1' }
const legacyStopPartition = 'RUNNER_STOPS'
const legacyStopKey = JSON.stringify([channelId, stopTarget.threadTs])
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
      repositories: repositoriesReader(config, ports.config),
      threads: ports.collaboration.threadSettings,
      runtimeFor: () => runtime,
      converse: core.converse,
      scope: {
        jobs: jobControl.jobs,
        pending: jobControl.pending,
        execution: jobControl.execution,
      },
      provider: fake,
      publisher,
      runs: ports.session,
      botName: config.channel.botName,
    }
  })

  afterEach(async () => {
    await drop()
  })

  it('posts the result of a run in the thread (AC3)', async () => {
    let delivered = false
    const send = fake.sendInput.bind(fake)
    fake.sendInput = async (...input) => {
      await send(...input)
      delivered = true
    }
    const run = executeRequest(deps, request('r1'))
    await until(() => delivered)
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

  // The pre-#149 runner queries the entire old partition and recomputes the two-part key.
  async function pollLegacyRunner(stop: (channel: string, thread: string) => Promise<void>) {
    for (const row of await table.query(legacyStopPartition)) {
      const channel = String(row['channelId'])
      const thread = String(row['threadTs'])
      await stop(channel, thread)
      await table.delete(legacyStopPartition, JSON.stringify([channel, thread]))
    }
  }

  it('keeps new Lambda stops away from an old runner during cutover and rollback', async () => {
    const stops = dynamoStopStore(table)
    const oldStop = vi.fn(async () => {})
    const newStop = vi.fn(async () => {})
    await stops.request(stopTarget)

    await pollLegacyRunner(oldStop)
    await pollLegacyRunner(oldStop)
    expect({ oldCalls: oldStop.mock.calls, pending: await stops.pending() }).toEqual({
      oldCalls: [],
      pending: [stopTarget],
    })

    await pollStops(stops, newStop)
    await pollStops(stops, newStop)
    expect(newStop).toHaveBeenCalledExactlyOnceWith(stopTarget)
    expect(await stops.pending()).toEqual([])
    expect(await table.query(legacyStopPartition)).toEqual([])
  })

  it('leaves old Lambda stops for the owning runner through a rollback', async () => {
    await table.put({
      pk: legacyStopPartition,
      sk: legacyStopKey,
      channelId,
      threadTs: stopTarget.threadTs,
    })
    const stops = dynamoStopStore(table)
    const newStop = vi.fn(async () => {})
    await pollStops(stops, newStop)
    expect({
      newCalls: newStop.mock.calls,
      legacyRow: await table.get(legacyStopPartition, legacyStopKey),
    }).toEqual({
      newCalls: [],
      legacyRow: expect.objectContaining({ sk: legacyStopKey }),
    })

    const oldStop = vi.fn(async () => {})
    await pollLegacyRunner(oldStop)
    await pollLegacyRunner(oldStop)
    expect(oldStop).toHaveBeenCalledExactlyOnceWith(channelId, stopTarget.threadTs)
    expect(await table.query(legacyStopPartition)).toEqual([])
  })

  it('keeps reviewed-head rows available for an owning-generation drain', async () => {
    const reviewedKey = jobKey(stopTarget)
    await table.put({ pk: legacyStopPartition, sk: reviewedKey, ...stopTarget })
    const stop = vi.fn(async () => {})
    await pollStops(dynamoStopStore(table), stop)
    expect(stop.mock.calls).toEqual([])
    expect(await table.get(legacyStopPartition, reviewedKey)).toMatchObject(stopTarget)
  })

  it('refuses to record a stop without workspace identity', async () => {
    const stops = dynamoStopStore(table)
    await expect(stops.request({ ...stopTarget, teamId: '' })).rejects.toThrow('workspace')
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
