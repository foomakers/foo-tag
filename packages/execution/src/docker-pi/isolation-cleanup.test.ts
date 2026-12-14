import { once } from 'node:events'
import { promises as fs } from 'node:fs'
import { rmdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, expect, it, onTestFinished, vi } from 'vitest'
import { fakeProviderProxies } from '../test-utils/fake-model-proxy.js'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { DockerLifecycle, FailClosedError, type DockerRuntime } from './docker-lifecycle.js'
import { NodeDockerRuntime, type DockerExec } from './node-docker-runtime.js'
import { DockerPiSandboxProvider } from './provider.js'

vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return { ...original, rmdir: vi.fn(original.rmdir) }
})

const checks = ['network', 'database', 'workspace']
const request = { channelId: 'C1', repo: 'o/r', prompt: 'go' }

async function setup(exec: DockerExec) {
  vi.mocked(rmdir).mockReset()
  const root = await fs.mkdtemp(join(tmpdir(), 'probe-'))
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }))
  const database = join(root, 'db')
  const workspace = join(root, 'job')
  await fs.writeFile(database, 'fixture')
  await fs.mkdir(workspace)
  const sockets = []
  for (const name of ['cred.sock', 'model.sock']) {
    const hostPath = join(root, name)
    const server = createServer()
    await once(server.listen(hostPath), 'listening')
    onTestFinished(() => new Promise<void>(done => server.close(() => done())))
    sockets.push({ hostPath, containerPath: '/run/' + name })
  }

  const fake = new FakeDockerRuntime()
  const runtime: DockerRuntime = fake
  const node = new NodeDockerRuntime(exec, database)
  vi.spyOn(runtime, 'verifyIsolation').mockImplementation(node.verifyIsolation.bind(node))
  const attach = vi.spyOn(fake, 'attach')
  const provider = new DockerPiSandboxProvider({
    lifecycle: new DockerLifecycle(runtime),
    resolveMount: async () => ({ commit: 'abc', skills: [] }),
    prepareWorkspace: async () => workspace,
    image: 'fixture',
    ...fakeProviderProxies(sockets),
  })
  return { fake, attach, provider, root: await fs.realpath(root) }
}

async function blocked(cleanup: string, check?: string, output?: string) {
  const probes: string[] = []
  const { fake, attach, provider, root } = await setup(async args => {
    const probe = args[args.indexOf('--') + 1]!
    probes.push(probe)
    if (probe !== check) return 'denied'
    if (output === undefined) throw new Error('probe unavailable')
    return output
  })
  if (cleanup === 'ENOENT') {
    // Race the real removal so the OS reports the missing sibling.
    vi.mocked(rmdir).mockImplementationOnce(async path => {
      await fs.rmdir(path)
      await fs.rmdir(path)
    })
  }
  const error = await provider.startJob(request).catch((cause: unknown) => cause)
  assert.instanceOf(error, FailClosedError)
  expect(error.reason).toBe('self-test-failed')
  expect(probes).toEqual(check ? checks.slice(0, checks.indexOf(check) + 1) : checks)
  expect(rmdir).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(join(root, '.isolation-')))
  expect(attach).not.toHaveBeenCalled()
  expect(fake.created).toHaveLength(1)
  expect(fake.removed).toEqual([fake.created[0]!.id])
  expect(fake.pis.get(fake.created[0]!.id)?.commands).toEqual([])
  if (cleanup === 'ENOENT') {
    expect(error.message).toContain('workspace host check failed')
    expect(error.message).toContain('ENOENT')
    expect(error.message).toContain('rmdir')
  } else {
    expect(error.message).not.toMatch(/workspace host check|ENOENT|rmdir/)
  }
  return error.message
}

describe.each(['ENOENT', 'ok'])('sibling cleanup %s', cleanup => {
  describe.each(checks)('%s probe', check => {
    it.each([
      ['reachable', 'reachable', 'reachable'],
      ['empty', '', 'received ""'],
      ['unavailable', undefined, 'probe unavailable'],
    ] as const)('reports %s through startJob', async (_, output, detail) => {
      const message = await blocked(cleanup, check, output)
      expect(message).toContain(check + ' isolation check failed')
      expect(message).toContain(detail)
    })
  })

  it('handles three denials', async () => {
    if (cleanup === 'ENOENT') {
      expect(await blocked(cleanup)).not.toContain('isolation check failed')
      return
    }
    const probes: string[] = []
    const { provider, fake, attach } = await setup(async args => {
      probes.push(args[args.indexOf('--') + 1]!)
      return 'denied'
    })
    const { jobId } = await provider.startJob(request)
    expect(probes).toEqual(checks)
    expect(rmdir).toHaveBeenCalledOnce()
    expect(attach).toHaveBeenCalledOnce()
    expect(rmdir).toHaveBeenCalledBefore(attach)
    expect(fake.pis.get(jobId)?.commands).toEqual([{ type: 'prompt', message: request.prompt }])
    await provider.stop(jobId)
  })
})
