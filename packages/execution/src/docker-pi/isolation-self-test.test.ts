import { execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { temporaryRoot } from '../egress-proxy/__tests__/client.js'
import { createEgressProxy } from '../egress-proxy/socket.js'
import { runIsolationSelfTest } from './isolation-self-test.js'

const targets = { database: '/host/service.sqlite', workspace: '/host/jobs/other' }
const checks = ['network', 'database', 'workspace'] as const

describe('running-container isolation checks', () => {
  it('requires explicit denial from each probe in the same container', async () => {
    const exec = vi.fn(async (_args: readonly string[]) => 'denied\n')
    await runIsolationSelfTest(exec, 'job-id', targets)
    expect(exec).toHaveBeenCalledTimes(3)
    for (const [index, call] of exec.mock.calls.entries()) {
      expect(call[0]).toEqual(expect.arrayContaining(['exec', 'job-id', 'node', checks[index]]))
    }
    expect(exec.mock.calls[1]?.[0]).toContain(targets.database)
    expect(exec.mock.calls[2]?.[0]).toContain(targets.workspace)
  })

  it.each(checks.flatMap(check => ['reachable', '', 'error'].map(result => ({ check, result }))))(
    'rejects $check when its result is "$result"',
    async ({ check, result }) => {
      const exec = async (args: readonly string[]) => {
        if (!args.includes(check)) return 'denied'
        if (result === 'error') throw new Error('probe unavailable')
        return result
      }
      await expect(runIsolationSelfTest(exec, 'job-id', targets)).rejects.toThrow(check)
    },
  )
})

describe('the egress socket check', () => {
  /** Runs the egress probe on this host; the other checks need a container. */
  const probe = (egress: string) =>
    runIsolationSelfTest(
      async args => {
        if (!args.includes('egress')) return 'denied'
        const [, ...script] = args.slice(args.indexOf('node'))
        return (await promisify(execFile)(process.execPath, script)).stdout
      },
      'job-id',
      { ...targets, egress },
    )

  it('passes when the proxy of the job answers with a refusal', async () => {
    const denials: unknown[] = []
    const lease = await createEgressProxy({
      socketRoot: await temporaryRoot(),
      denials: { append: async row => void denials.push(row) },
      logger: { warn: () => {}, error: () => {} },
    }).open({ level: 'open' })
    onTestFinished(() => lease.close())
    await probe(lease.socket.hostPath)
    expect(denials).toEqual([])
  })

  it.each([
    ['nothing listens', undefined],
    ['the proxy lets a loopback address through', 'HTTP/1.1 200 OK\r\n\r\n'],
    ['the proxy leaves without an answer', ''],
  ])('fails when %s', async (_, answer) => {
    const path = join(await temporaryRoot(), 's')
    if (answer !== undefined) {
      const server = createServer(socket => void socket.on('error', () => {}).end(answer))
      await new Promise<void>(ready => server.listen(path, ready))
      onTestFinished(() => void server.close())
    }
    await expect(probe(path)).rejects.toThrow('egress isolation check failed')
  })
})
