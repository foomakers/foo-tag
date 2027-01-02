import { execFile } from 'node:child_process'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { destination } from '../egress-proxy/__tests__/client.js'
import { createEgressProxy } from '../egress-proxy/socket.js'
import type { StartJobRequest } from '../sandbox-provider.js'
import { fakeProviderProxies } from '../test-utils/fake-model-proxy.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { NodeDockerRuntime } from './node-docker-runtime.js'
import { pluginCopy } from './plugin-copy.js'
import { DockerPiSandboxProvider } from './provider.js'

const execFileAsync = promisify(execFile)
const enabled = process.env['PI_ISOLATION_INTEGRATION'] === '1'

// Gate B runs on the Docker host with PI_ISOLATION_INTEGRATION=1 and PI_IMAGE.
// The RPC stand-in consumes stdin while the suite checks the running job.
class IsolationRuntime extends NodeDockerRuntime {
  override attach(id: string) {
    return super.attach(id, ['node', '-e', 'process.stdin.resume()'])
  }
}

async function probe(id: string, script: string, ...args: string[]) {
  const { stdout } = await execFileAsync(
    'docker',
    ['exec', id, 'node', '-e', script, '--', ...args],
    {
      timeout: 5000,
    },
  )
  return stdout.trim()
}

async function verifyEgress(
  jobIds: string[],
  { dialled }: Awaited<ReturnType<typeof destination>>,
  denials: object[],
) {
  const connectTo = `
    const req = require('node:http').request({
      socketPath: '/run/egress-proxy.sock', method: 'CONNECT', path: process.argv[1],
    })
    req.on('connect', (res, s) => { console.log(res.statusCode); s.destroy() })
    req.on('error', e => console.log(e.code))
    req.end()
  `
  const forbiddenHosts = [
    'evil.com',
    'auth.openai.com',
    'api.openai.com',
    'claude.ai',
    'api.anthropic.com',
  ]
  for (const id of jobIds) {
    expect(await probe(id, connectTo, 'github.com:443')).toBe('200')
    for (const host of forbiddenHosts) expect(await probe(id, connectTo, `${host}:443`)).toBe('403')
  }
  expect(dialled).toEqual(jobIds.map(() => ['140.82.121.4', 443]))
  expect(denials).toEqual(
    jobIds.flatMap(id => forbiddenHosts.map(host => ({ run: `run-${id}`, host, port: 443 }))),
  )
}

async function stopJob(provider: DockerPiSandboxProvider, id: string) {
  await provider.stop(id)
  const remaining = await execFileAsync('docker', ['ps', '-aq', '--filter', `id=${id}`])
  expect(remaining.stdout.trim()).toBe('')
}

it.skipIf(!enabled)(
  'isolates concurrent Docker workspaces and denies personal provider egress',
  async () => {
    const image = process.env['PI_IMAGE']
    if (!image) throw new Error('Gate B requires PI_IMAGE')
    const root = await mkdtemp(join(await realpath(tmpdir()), 'gate-b-'))
    const database = join(root, 'service.sqlite')
    const workspace = join(root, 'job')
    const other = join(root, 'other-job')
    const claudeLogin = join(root, 'claude-code-synthetic-login')
    const codexLogin = join(root, 'codex-synthetic-login')
    const sockets = ['credential', 'model'].map(name => ({
      hostPath: join(root, name + '.sock'),
      containerPath: '/run/' + name + '-proxy.sock',
    }))
    const skill = { plugin: 'flow', name: 'notes', dir: 'skills/notes' }
    const plugins = [{ repo: 'acme/skills', commit: 'a'.repeat(40), ...skill }]
    const servers = sockets.map(() => createServer())
    const runtime = new IsolationRuntime(undefined, database)
    const denials: object[] = []
    const sink = await destination()
    const egressProxy = createEgressProxy({
      socketRoot: root,
      denials: { append: async ({ run, host, port }) => void denials.push({ run, host, port }) },
      logger: { warn: () => {}, error: () => {} },
      resolve: async () => ['140.82.121.4'],
      dial: sink.dial,
    })
    const provider = new DockerPiSandboxProvider({
      lifecycle: new DockerLifecycle(runtime),
      image,
      ...fakeProviderProxies(sockets),
      egressProxy,
      resolveMount: async () => ({ commit: 'fixture', skills: [], plugins }),
      copyPlugins: pluginCopy({
        root,
        filesAt: async () => async () => [
          { path: 'SKILL.md', content: Buffer.from('plugin skill') },
        ],
      }),
      prepareWorkspace: async repo => (repo === 'test/repo' ? workspace : other),
      stopTimeoutMs: 1,
    })
    const jobIds: string[] = []
    try {
      await chmod(root, 0o755)
      await mkdir(workspace)
      await chmod(workspace, 0o777)
      await mkdir(other)
      await chmod(other, 0o777)
      await writeFile(join(workspace, 'visible'), 'this job')
      await writeFile(join(other, 'private'), 'another job')
      await writeFile(claudeLogin, 'synthetic Claude login', { mode: 0o600 })
      const db = new DatabaseSync(database)
      try {
        db.exec('CREATE TABLE jobs (id INTEGER PRIMARY KEY)')
      } finally {
        db.close()
      }
      for (const [index, server] of servers.entries()) {
        await new Promise<void>((ready, fail) => {
          server.once('error', fail)
          server.listen(sockets[index]!.hostPath, ready)
        })
      }
      const start = performance.now()
      const request = {
        ...{ channelId: 'C', repo: 'test/repo', prompt: 'hold' },
        snapshot: {
          ...{ environmentId: 'e1', agent: 'pi', setupScript: '', variables: [] },
          ...{ provider: 'anthropic', model: 'claude-x' },
          network: { level: 'allowlist', domains: ['github.com'] },
        },
      } satisfies StartJobRequest
      const { jobId } = await provider.startJob(request)
      jobIds.push(jobId)
      const sibling = await provider.startJob({ ...request, channelId: 'D', repo: 'test/sibling' })
      jobIds.push(sibling.jobId)
      await writeFile(codexLogin, 'synthetic Codex login created after startup', { mode: 0o600 })
      expect(await readFile(claudeLogin, 'utf8')).toBe('synthetic Claude login')
      expect(await readFile(codexLogin, 'utf8')).toBe('synthetic Codex login created after startup')
      console.info(`Gate B job start: ${Math.round(performance.now() - start)} ms`)
      const read =
        "try { console.log(require('node:fs').readFileSync(process.argv[1], 'utf8')) } catch (e) { console.log(e.code) }"
      expect(await probe(jobId, read, '/workspace/visible')).toBe('this job')
      expect(await probe(sibling.jobId, read, '/workspace/private')).toBe('another job')
      expect(await probe(jobId, read, '/workspace/private')).toBe('ENOENT')
      expect(await probe(sibling.jobId, read, '/workspace/visible')).toBe('ENOENT')
      const manifest = '/plugins/acme/skills/skills/notes/SKILL.md'
      expect(await probe(jobId, read, manifest)).toBe('plugin skill')
      const write =
        "try { require('node:fs').writeFileSync(process.argv[1], 'x'); console.log('written') } catch (e) { console.log(e.code) }"
      for (const path of [manifest, '/plugins/new'])
        expect(await probe(jobId, write, path)).toMatch(/^(EROFS|EACCES)$/)
      // What the clone would carry into a patch: the plugin files are not there.
      expect(await readdir(workspace)).toEqual(['visible'])
      for (const [id, ownWorkspace] of [
        [jobId, workspace],
        [sibling.jobId, other],
      ] as const) {
        expect(await probe(id, write, '/workspace/output')).toBe('written')
        expect(await readFile(join(ownWorkspace, 'output'), 'utf8')).toBe('x')
        for (const path of [database, claudeLogin, codexLogin])
          expect(await probe(id, read, path)).toMatch(/^(ENOENT|EACCES)$/)
      }
      expect(await probe(jobId, read, join(other, 'private'))).toMatch(/^(ENOENT|EACCES)$/)
      expect(await probe(sibling.jobId, read, join(workspace, 'visible'))).toMatch(
        /^(ENOENT|EACCES)$/,
      )
      expect(
        await probe(
          jobId,
          `
      const s = require('node:net').connect(443, '1.1.1.1')
      s.on('connect', () => { console.log('connected'); s.destroy() })
      s.on('error', e => console.log(e.code))
    `,
        ),
      ).toMatch(/^(ENETUNREACH|EHOSTUNREACH)$/)
      await verifyEgress(jobIds, sink, denials)
    } finally {
      try {
        const stopped = await Promise.allSettled(jobIds.map(id => stopJob(provider, id)))
        expect(stopped).toEqual(jobIds.map(() => ({ status: 'fulfilled', value: undefined })))
      } finally {
        for (const server of servers) {
          if (server.listening) await new Promise<void>(done => server.close(() => done()))
        }
        await rm(root, { recursive: true, force: true })
      }
    }
    await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
  },
  60_000,
)

it.skipIf(!enabled)(
  'isolates the workspace-only personal profile from both provider homes on Linux',
  async () => {
    const image = process.env['PI_IMAGE']
    if (!image) throw new Error('Gate B requires PI_IMAGE')
    const result = await execFileAsync('docker', ['image', 'inspect', '--format', '{{.Id}}', image])
    const root = await mkdtemp(join(await realpath(tmpdir()), 'personal-boundary-'))
    const database = join(root, 'service.sqlite')
    const jobs = ['claude-code', 'codex'].map(provider => ({
      home: join(root, provider + '-home'),
      workspace: join(root, provider + '-workspace'),
    }))
    const lifecycle = new DockerLifecycle(new IsolationRuntime(undefined, database))
    const ids: string[] = []
    try {
      await writeFile(database, 'fake database')
      for (const job of jobs) {
        await mkdir(job.home, { mode: 0o700 })
        await mkdir(job.workspace)
        await chmod(job.workspace, 0o777)
        await writeFile(join(job.home, 'canary-before'), 'fake login before startup', {
          mode: 0o600,
        })
        const { id } = await lifecycle.start({
          purpose: 'personal-workspace',
          image: result.stdout.trim(),
          workspaceDir: job.workspace,
          trustedHome: job.home,
          sockets: [],
          command: ['node', '-e', 'process.stdin.resume()'],
        })
        ids.push(id)
      }
      for (const job of jobs) {
        await writeFile(join(job.home, 'canary-after'), 'fake login after startup', { mode: 0o600 })
      }
      for (const [index, id] of ids.entries()) {
        const appearance = await probe(
          id,
          `
          const fs = require('node:fs')
          fs.writeFileSync('/workspace/own', 'job ' + process.argv[1])
          const forbidden = process.argv.slice(2)
          if (forbidden.some(path => fs.existsSync(path))) throw new Error('unexpected mount')
          if (fs.readFileSync('/proc/1/environ', 'utf8').includes('ACCESS_TOKEN=')) throw new Error('secret environment')
          console.log(fs.readFileSync('/workspace/own', 'utf8'))
        `,
          String(index),
          database,
          '/run/model.sock',
          '/run/cred.sock',
          '/run/egress-proxy.sock',
          ...jobs.flatMap(job => [
            job.workspace,
            join(job.home, 'canary-before'),
            join(job.home, 'canary-after'),
          ]),
        )
        expect(appearance).toBe('job ' + index)
        expect(await readFile(join(jobs[index]!.workspace, 'own'), 'utf8')).toBe(appearance)
      }
    } finally {
      await Promise.all(ids.map(id => lifecycle.stop(id)))
      await rm(root, { recursive: true, force: true })
    }
    for (const id of ids) {
      const remaining = await execFileAsync('docker', ['ps', '-aq', '--filter', `id=${id}`])
      expect(remaining.stdout.trim()).toBe('')
    }
  },
  90_000,
)
