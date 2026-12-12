import { once } from 'node:events'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { DockerLifecycle, type DockerRuntime } from './docker-lifecycle.js'
import { NodeDockerRuntime } from './node-docker-runtime.js'

async function socketJob() {
  const root = await mkdtemp(join(tmpdir(), 'proxies-'))
  const servers = [createServer(), createServer()]
  onTestFinished(async () => {
    for (const server of servers) {
      if (server.listening) await new Promise<void>(done => server.close(() => done()))
    }
    await rm(root, { recursive: true, force: true })
  })
  const credential = join(root, 'cred.sock')
  const model = join(root, 'model.sock')
  const alias = join(root, 'alias.sock')
  const database = join(root, 'db')
  const workspaceDir = join(root, 'job')
  await mkdir(workspaceDir)
  await writeFile(database, 'fixture')
  await once(servers[0]!.listen(credential), 'listening')
  await once(servers[1]!.listen(model), 'listening')

  const probes: string[] = []
  const node = new NodeDockerRuntime(async args => {
    probes.push(args[args.indexOf('--') + 1]!)
    return 'denied'
  }, database)
  const fake = new FakeDockerRuntime()
  const runtime: DockerRuntime = fake
  vi.spyOn(runtime, 'verifyIsolation').mockImplementation(node.verifyIsolation.bind(node))
  const start = (modelPath: string) =>
    new DockerLifecycle(runtime).start({
      image: 'fixture',
      workspaceDir,
      sockets: [
        { hostPath: credential, containerPath: '/run/cred.sock' },
        { hostPath: modelPath, containerPath: '/run/model.sock' },
      ],
      command: ['pi'],
    })
  return { start, fake, probes, credential, model, alias }
}

describe('proxy socket identities', () => {
  it.each(['direct', 'symlink'])('accepts distinct sockets via %s paths', async kind => {
    const job = await socketJob()
    if (kind === 'symlink') await symlink(job.model, job.alias)
    const { id } = await job.start(kind === 'direct' ? job.model : job.alias)
    expect(job.probes).toEqual(['network', 'database', 'workspace'])
    expect(job.fake.commands.get(id)).toEqual(['pi'])
  })

  it.each(['symlink', 'hard link', 'missing socket', 'regular file'])(
    'rejects a %s in place of the model socket before probes and attach',
    async kind => {
      const job = await socketJob()
      if (kind === 'symlink') await symlink(job.credential, job.alias)
      if (kind === 'hard link') await link(job.credential, job.alias)
      if (kind === 'regular file') await writeFile(job.alias, 'fixture')
      await expect(job.start(job.alias)).rejects.toMatchObject({
        name: 'FailClosedError',
        reason: 'self-test-failed',
      })
      expect(job.probes).toEqual([])
      expect(job.fake.commands.size).toBe(0)
      expect(job.fake.removed).toEqual([job.fake.created[0]!.id])
    },
  )

  it('rejects duplicate source paths before creation', async () => {
    const job = await socketJob()
    await expect(job.start(job.credential)).rejects.toMatchObject({ reason: 'unsafe-spec' })
    expect(job.fake.created).toHaveLength(0)
  })
})
