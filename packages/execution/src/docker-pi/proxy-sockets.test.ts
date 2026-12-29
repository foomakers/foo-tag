import { once } from 'node:events'
import { promises as fs } from 'node:fs'
import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, describe, expect, it, onTestFinished, vi } from 'vitest'
import { fakeProviderProxies } from '../test-utils/fake-model-proxy.js'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { DockerLifecycle, FailClosedError, type DockerRuntime } from './docker-lifecycle.js'
import { NodeDockerRuntime } from './node-docker-runtime.js'
import { DockerPiSandboxProvider } from './provider.js'

vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...original,
    realpath: vi.fn(original.realpath),
    stat: vi.fn(original.stat),
    mkdtemp: vi.fn(original.mkdtemp),
    rmdir: vi.fn(original.rmdir),
  }
})

async function hostPaths() {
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

  return { database, workspaceDir, credential, model, alias }
}

const mappings = [
  ['/run/cred.sock', '/run/model.sock', false],
  ['/run/cred.sock', '/run/model.sock', true],
  ['/run/cred.sock', '/run/model-proxy.sock', false],
  ['/run/cred.sock', '/run/model-proxy.sock', true],
  ['/run/credential-proxy.sock', '/run/model.sock', false],
  ['/run/credential-proxy.sock', '/run/model.sock', true],
  ['/run/credential-proxy.sock', '/run/model-proxy.sock', false],
  ['/run/credential-proxy.sock', '/run/model-proxy.sock', true],
] as const

type Paths = Awaited<ReturnType<typeof hostPaths>>
const denied = ['network', 'database', 'workspace']

/** A listening third socket and its mount. */
async function withEgress(paths: Paths) {
  const hostPath = join(dirname(paths.model), 'egress.sock')
  const server = createServer()
  onTestFinished(() => void server.close())
  await once(server.listen(hostPath), 'listening')
  return { hostPath, containerPath: '/run/egress-proxy.sock' }
}

function checkedJob(
  paths: Omit<Paths, 'database'> & { database: string | undefined },
  [cred, model, reverse]: readonly [string, string, boolean] = mappings[0],
) {
  const probes: string[] = []
  const node = new NodeDockerRuntime(async args => {
    expect(attach).not.toHaveBeenCalled()
    probes.push(args[args.indexOf('--') + 1]!)
    return 'denied'
  }, paths.database)
  const fake = new FakeDockerRuntime()
  const runtime: DockerRuntime = fake
  vi.spyOn(runtime, 'verifyIsolation').mockImplementation(node.verifyIsolation.bind(node))
  const attach = vi.spyOn(fake, 'attach')
  const sockets = [
    { hostPath: paths.credential, containerPath: cred },
    { hostPath: paths.model, containerPath: model },
  ]
  if (reverse) sockets.reverse()
  const lifecycle = new DockerLifecycle(runtime)
  const spec = { image: 'fixture', workspaceDir: paths.workspaceDir, sockets, command: ['pi'] }
  return { fake, attach, probes, lifecycle, spec, start: () => lifecycle.start(spec) }
}

describe('proxy socket identities', () => {
  it.each(['direct', 'symlink'])('accepts distinct sockets via %s paths', async kind => {
    const paths = await hostPaths()
    if (kind === 'symlink') await symlink(paths.model, paths.alias)
    const job = checkedJob({ ...paths, model: kind === 'direct' ? paths.model : paths.alias })
    const { id } = await job.start()
    expect(job.probes).toEqual(denied)
    expect(job.fake.commands.get(id)).toEqual(['pi'])
  })

  it.each(['symlink', 'hard link', 'missing socket', 'regular file'])(
    'rejects a %s in place of the model socket before probes and attach',
    async kind => {
      const paths = await hostPaths()
      if (kind === 'symlink') await symlink(paths.credential, paths.alias)
      if (kind === 'hard link') await link(paths.credential, paths.alias)
      if (kind === 'regular file') await writeFile(paths.alias, 'fixture')
      const job = checkedJob({ ...paths, model: paths.alias })
      await blocked(job, job.start())
    },
  )

  it('rejects duplicate source paths before creation', async () => {
    const paths = await hostPaths()
    const job = checkedJob({ ...paths, model: paths.credential })
    await expect(job.start()).rejects.toMatchObject({ reason: 'unsafe-spec' })
    expect(job.fake.created).toHaveLength(0)
  })
})

const checks = {
  database: /database|\bdb\b/i,
  workspace: /workspace/i,
  credential: /cred(?:ential)?/i,
  model: /model/i,
}
type Role = keyof typeof checks
const roles = ['database', 'workspace', 'credential', 'model'] as const

function missing(paths: Paths, role: Role) {
  return { ...paths, [role === 'workspace' ? 'workspaceDir' : role]: paths.alias }
}

type Job = ReturnType<typeof checkedJob>

async function blocked(job: Job, result: Promise<unknown>, expectedProbes: string[] = []) {
  const error = await result.catch((cause: unknown) => cause)
  assert.instanceOf(error, FailClosedError)
  expect(error.reason).toBe('self-test-failed')
  expect(job.probes).toEqual(expectedProbes)
  expect(job.attach).not.toHaveBeenCalled()
  expect(job.fake.created).toHaveLength(1)
  expect(job.fake.removed).toEqual([job.fake.created[0]!.id])
  expect([...job.fake.pis.values()].flatMap(pi => pi.commands)).toEqual([])
  return error.message
}

function expectMissing(message: string, role: Role) {
  expect(message).toContain('ENOENT')
  // An OS error can echo a pathname containing a role. Only count the diagnostic.
  const detail = message.replace(/'\/[^']*'/g, '')
  const named = Object.entries(checks).filter(([, pattern]) => pattern.test(detail))
  expect
    .soft(
      named.map(([name]) => name),
      message,
    )
    .toEqual([role])
}

it.each(mappings)(
  'names the missing host check for %s and %s (reversed %s)',
  async (cred, model, reverse) => {
    const paths = await hostPaths()
    for (const role of roles) {
      const job = checkedJob(missing(paths, role), [cred, model, reverse])
      expectMissing(await blocked(job, job.start()), role)
    }
  },
)

describe.each(mappings)('%s and %s (reversed %s)', (cred, model, reverse) => {
  it.each(['direct', 'symlink'])('valid %s mounts attach once after denied probes', async kind => {
    const paths = await hostPaths()
    if (kind === 'symlink') {
      await symlink(paths.model, paths.alias)
      paths.model = paths.alias
    }
    const job = checkedJob(paths, [cred, model, reverse])
    const { id } = await job.start()
    expect(job.probes).toEqual(denied)
    expect(job.attach).toHaveBeenCalledExactlyOnceWith(id, ['pi'])
  })

  it.each(['database', 'credential', 'model'] as const)(
    'reports %s disappearing at stat',
    async role => {
      const paths = await hostPaths()
      // Resolve a neutral name, then race the real stat by unlinking its target.
      await rename(paths[role], paths.alias)
      paths[role] = paths.alias
      const target = await fs.realpath(paths.alias)
      vi.mocked(realpath).mockImplementation(async path => {
        const resolved = await fs.realpath(path)
        if (resolved === target) await fs.unlink(resolved)
        return resolved
      })
      onTestFinished(() => {
        vi.mocked(realpath).mockReset()
      })
      const job = checkedJob(paths, [cred, model, reverse])
      const message = await blocked(job, job.start())
      expect(vi.mocked(stat).mock.calls.map(([path]) => path)).toContain(target)
      expectMissing(message, role)
    },
  )
})

it.each(['mkdtemp', 'rmdir'])('reports workspace sibling %s failure', async operation => {
  const job = checkedJob(await hostPaths())
  const cause = Object.assign(new Error(`ENOENT: no such file or directory, ${operation}`), {
    code: 'ENOENT',
  })
  if (operation === 'mkdtemp') vi.mocked(mkdtemp).mockRejectedValueOnce(cause)
  else vi.mocked(rmdir).mockRejectedValueOnce(cause)
  const message = await blocked(job, job.start(), operation === 'mkdtemp' ? [] : denied)
  expectMissing(message, 'workspace')
})

describe('the egress socket', () => {
  const start = (job: Job, egress: { hostPath: string; containerPath: string }) =>
    job.lifecycle.start({ ...job.spec, sockets: [...job.spec.sockets, egress] })

  it('is checked in the container after the other probes', async () => {
    const paths = await hostPaths()
    const job = checkedJob(paths)
    await start(job, await withEgress(paths))
    expect(job.probes).toEqual([...denied, 'egress'])
  })

  it('is named when it is missing', async () => {
    const paths = await hostPaths()
    const job = checkedJob(paths)
    const egress = { hostPath: paths.alias, containerPath: '/run/egress-proxy.sock' }
    const message = await blocked(job, start(job, egress))
    expect(message).toContain('egress socket host check failed')
  })

  it('cannot be another proxy under a second name', async () => {
    const paths = await hostPaths()
    await symlink(paths.model, paths.alias)
    const job = checkedJob(paths)
    const egress = { hostPath: paths.alias, containerPath: '/run/egress-proxy.sock' }
    expect(await blocked(job, start(job, egress))).toContain('distinct sockets')
  })
})

describe('host boundaries', () => {
  it.each([undefined, '', ':memory:'])('rejects DB_PATH %s', async database => {
    vi.stubEnv('DB_PATH', database)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const paths = await hostPaths()
    const job = checkedJob({ ...paths, database })
    expect(await blocked(job, job.start())).toMatch(/database probe requires a host database file/i)
  })

  it('rejects a directory as the database', async () => {
    const paths = await hostPaths()
    await mkdir(paths.alias)
    const job = checkedJob({ ...paths, database: paths.alias })
    expect(await blocked(job, job.start())).toMatch(/database probe target must be a file/i)
  })

  it('rejects a database resolving inside the workspace', async () => {
    const paths = await hostPaths()
    const inside = join(paths.workspaceDir, 'data')
    await writeFile(inside, 'fixture')
    await symlink(inside, paths.alias)
    const job = checkedJob({ ...paths, database: paths.alias })
    expect(await blocked(job, job.start())).toMatch(/database is inside the mounted workspace/i)
  })

  describe.each(['credential', 'model'] as const)('%s socket', role => {
    it.each(['regular file', 'docker.sock alias'])('rejects a %s', async kind => {
      const paths = await hostPaths()
      if (kind === 'regular file') await writeFile(paths.alias, 'fixture')
      else {
        const docker = join(dirname(paths.alias), 'docker.sock')
        await rename(paths[role], docker)
        await symlink(docker, paths.alias)
      }
      const job = checkedJob({ ...paths, [role]: paths.alias })
      const message = await blocked(job, job.start())
      expect(message).toMatch(/invalid proxy socket/i)
      expect(message).toContain(paths.alias)
    })
  })
})

it.each(roles)('startJob reports the missing %s check before any prompt', async role => {
  const paths = missing(await hostPaths(), role)
  const job = checkedJob(paths)
  const provider = new DockerPiSandboxProvider({
    lifecycle: job.lifecycle,
    resolveMount: async () => ({ commit: 'c0ffee', skills: [] }),
    prepareWorkspace: async () => paths.workspaceDir,
    image: job.spec.image,
    ...fakeProviderProxies(job.spec.sockets),
  })
  const result = provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
  expectMissing(await blocked(job, result), role)
})
