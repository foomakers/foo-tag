import { installAgent } from '@learnn/execution'
import { recordingLogger } from '@learnn/session/test-utils'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { routeChat } from '../../chat.js'
import { compose } from '../../compose.js'
import { handoffBuild } from '../../runner/handoff.js'
import { InMemoryRunQueue } from '../../runner/queue.js'
import { createWorker } from '../worker.js'

it('starts the runner only for the current claim and leaves a failed handoff retryable', async () => {
  const { ports, close } = openSqliteStorage()
  onTestFinished(close)
  const chat = routeChat({})
  const { logger } = recordingLogger()
  const core = await compose(makeTestConfig({ channels: [] }), logger, chat, {
    storage: () => ({ ports, dataDir: '/tmp' }),
    recovery: false,
  })
  const runner = new InMemoryRunQueue()
  const starts: number[] = []
  const starter = { start: async () => void starts.push(runner.size) }
  const worker = createWorker({
    ...core,
    rawEvents: ports.slack.rawEvents,
    chat,
    logger,
    agentBuild: { store: ports.config, dispatch: handoffBuild({ queue: runner, starter }) },
  })

  const build = 'claude-code'
  const claim = async () => {
    let id = ''
    await installAgent(ports.config, build, { dispatch: async attempt => void (id = attempt) })
    expect(id).toBeTruthy()
    return id
  }
  const deliver = (id: string) => {
    const body = JSON.stringify({ kind: 'agent-build', build, id })
    return worker({ Records: [{ body }] } as never, { getRemainingTimeInMillis: () => 600_000 })
  }
  const first = await claim()
  const send = runner.send
  runner.send = async () => {
    throw new Error('private queue address')
  }
  await deliver(first)
  expect(await ports.config.getAgent(build)).toMatchObject({
    state: 'failed',
    reason: 'Runner dispatch failed',
  })
  runner.send = send
  const second = await claim()
  await deliver(first)
  expect(starts).toEqual([0])
  await deliver(second)
  expect(starts).toEqual([0, 0])
  expect((await runner.receive(2)).map(item => item.request)).toEqual([{ id: second, build }])
  expect(await ports.config.getAgent(build)).toMatchObject({
    state: 'installing',
    attemptId: second,
  })
})
