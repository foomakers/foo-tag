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

it.skipIf(!enabled)(
  'denies Internet, service SQLite and a sibling clone inside a started job',
  async () => {
    const image = process.env['PI_IMAGE']
    if (!image) throw new Error('Gate B requires PI_IMAGE')
    const root = await mkdtemp(join(await realpath(tmpdir()), 'gate-b-'))
    const database = join(root, 'service.sqlite')
    const workspace = join(root, 'job')
    const other = join(root, 'other-job')
    const loginFixtures = ['claude-code', 'codex'].map(provider =>
      join(root, `${provider}-synthetic-login`),
    )
    const sockets = ['credential', 'model'].map(name => ({
      hostPath: join(root, name + '.sock'),
      containerPath: '/run/' + name + '-proxy.sock',
    }))
    const skill = { plugin: 'flow', name: 'notes', dir: 'skills/notes' }
    const plugins = [{ repo: 'acme/skills', commit: 'a'.repeat(40), ...skill }]
    const servers = sockets.map(() => createServer())
    const runtime = new IsolationRuntime(undefined, database)
    const denials: object[] = []
    const { dial, dialled } = await destination()
    const egressProxy = createEgressProxy({
      socketRoot: root,
      denials: { append: async ({ run, host, port }) => void denials.push({ run, host, port }) },
      logger: { warn: () => {}, error: () => {} },
      resolve: async () => ['140.82.121.4'],
      dial,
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
      prepareWorkspace: async () => workspace,
      stopTimeoutMs: 1,
    })
    let jobId: string | undefined
    try {
      await chmod(root, 0o755)
      await mkdir(workspace)
      await chmod(workspace, 0o777)
      await mkdir(other)
      await writeFile(join(workspace, 'visible'), 'this job')
      await writeFile(join(other, 'private'), 'another job')
      for (const path of loginFixtures) {
        await writeFile(path, 'synthetic login fixture', { mode: 0o600 })
        expect(await readFile(path, 'utf8')).toBe('synthetic login fixture')
      }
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
      const job = await provider.startJob({
        ...{ channelId: 'C', repo: 'test/repo', prompt: 'hold' },
        snapshot: {
          ...{ environmentId: 'e1', agent: 'pi', setupScript: '', variables: [] },
          ...{ provider: 'anthropic', model: 'claude-x' },
          network: { level: 'allowlist', domains: ['github.com'] },
        },
      })
      jobId = job.jobId
      console.info(`Gate B job start: ${Math.round(performance.now() - start)} ms`)
      const probe = async (script: string, ...args: string[]) =>
        (
          await execFileAsync('docker', ['exec', job.jobId, 'node', '-e', script, '--', ...args], {
            timeout: 5000,
          })
        ).stdout.trim()
      const read =
        "try { console.log(require('node:fs').readFileSync(process.argv[1], 'utf8')) } catch (e) { console.log(e.code) }"
      expect(await probe(read, '/workspace/visible')).toBe('this job')
      const manifest = '/plugins/acme/skills/skills/notes/SKILL.md'
      expect(await probe(read, manifest)).toBe('plugin skill')
      const write =
        "try { require('node:fs').writeFileSync(process.argv[1], 'x'); console.log('written') } catch (e) { console.log(e.code) }"
      for (const path of [manifest, '/plugins/new'])
        expect(await probe(write, path)).toMatch(/^(EROFS|EACCES)$/)
      // What the clone would carry into a patch: the plugin files are not there.
      expect(await readdir(workspace)).toEqual(['visible'])
      expect(await probe(write, '/workspace/output')).toBe('written')
      expect(await readFile(join(workspace, 'output'), 'utf8')).toBe('x')
      for (const path of [database, join(other, 'private'), ...loginFixtures]) {
        expect(await probe(read, path)).toMatch(/^(ENOENT|EACCES)$/)
      }
      expect(
        await probe(`
      const s = require('node:net').connect(443, '1.1.1.1')
      s.on('connect', () => { console.log('connected'); s.destroy() })
      s.on('error', e => console.log(e.code))
    `),
      ).toMatch(/^(ENETUNREACH|EHOSTUNREACH)$/)
      const connectTo = `
      const req = require('node:http').request({
        socketPath: '/run/egress-proxy.sock', method: 'CONNECT', path: process.argv[1],
      })
      req.on('connect', (res, s) => { console.log(res.statusCode); s.destroy() })
      req.on('error', e => console.log(e.code))
      req.end()
    `
      expect(await probe(connectTo, 'github.com:443')).toBe('200')
      expect(dialled).toEqual([['140.82.121.4', 443]])
      expect(await probe(connectTo, 'evil.com:443')).toBe('403')
      expect(denials).toEqual([{ run: `run-${jobId}`, host: 'evil.com', port: 443 }])
    } finally {
      try {
        if (jobId) {
          await provider.stop(jobId)
          const remaining = await execFileAsync('docker', ['ps', '-aq', '--filter', `id=${jobId}`])
          expect(remaining.stdout.trim()).toBe('')
        }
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
