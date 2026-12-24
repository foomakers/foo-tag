import { fakeProviderProxies } from '../test-utils/fake-model-proxy.js'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nodeGitRunner, type GitRunner } from '../repository-workspace/git-runner.js'
import { loadSkillSnapshot } from '../repository-workspace/skill-snapshot.js'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { DockerPiSandboxProvider } from './provider.js'
import { gitWorkspace } from './workspace.js'

const SECRET = 'ghs_SECRETTOKEN'
const CLEAN_URL = 'https://github.com/o/r.git'
const AUTH_URL = `https://x-access-token:${SECRET}@github.com/o/r.git`

let tmp: string
let source: string
let commit: string
let root: string

function sh(args: string[], cwd: string): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim()
}

/** Real git; the authenticated clone is served from a local repo, and — like real git — persists the URL it was given. */
const runner: GitRunner = async (args, cwd) => {
  if (args[0] !== 'clone') return nodeGitRunner(args, cwd)
  const dir = args.at(-1) as string
  const local = args.map(a => (a === CLEAN_URL ? `file://${source}` : a))
  const res = await nodeGitRunner(local, cwd)
  await nodeGitRunner(['remote', 'set-url', 'origin', CLEAN_URL], dir)
  return res
}

function prepare() {
  return gitWorkspace({ root, cloneUrl: () => AUTH_URL, branch: 'main', git: runner })
}

function allFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? allFiles(join(dir, e.name)) : [join(dir, e.name)],
  )
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'r1g1-'))
  source = join(tmp, 'src')
  root = join(tmp, 'jobs')
  mkdirSync(source)
  mkdirSync(root)
  sh(['init', '-b', 'main'], source)
  writeFileSync(join(source, 'a.txt'), 'a')
  sh(['add', '.'], source)
  sh(['commit', '-m', 'c'], source)
  commit = sh(['rev-parse', 'HEAD'], source)
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

it('r2-2 mounts the pinned skill snapshot after the bound branch advances', async () => {
  const url = pathToFileURL(source).href
  const snapshot = await loadSkillSnapshot(url)
  const workspace = gitWorkspace({ root, branch: snapshot.branch, cloneUrl: () => url })
  writeFileSync(join(source, 'a.txt'), 'new tip')
  sh(['commit', '-am', 'advance branch'], source)
  expect(sh(['rev-parse', 'HEAD'], source)).not.toBe(snapshot.commit)
  const dir = await workspace('o/r', snapshot.commit)
  expect(sh(['rev-parse', 'HEAD'], dir)).toBe(commit)
  expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a')
})

describe('prepared workspace holds no credential (r0-1, ADR-003)', () => {
  it('no file under <dir>/.git contains the clone token or userinfo', async () => {
    const dir = await prepare()('o/r', commit)
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a')
    for (const f of allFiles(join(dir, '.git'))) {
      const text = readFileSync(f).toString('latin1')
      expect(text, f).not.toContain(SECRET)
      expect(text, f).not.toContain('x-access-token')
    }
  })

  it('remote.origin.url, when present, carries no userinfo', async () => {
    const dir = await prepare()('o/r', commit)
    const cfg = readFileSync(join(dir, '.git', 'config'), 'utf8')
    expect(cfg).not.toMatch(/url\s*=\s*\S*:\/\/[^/\s]*@/)
  })
})

describe('workspace disposed with the job (r0-2, story edge cases)', () => {
  function provider(runtime: FakeDockerRuntime) {
    return new DockerPiSandboxProvider({
      ...fakeProviderProxies(),
      lifecycle: new DockerLifecycle(runtime),
      resolveMount: async () => ({ commit, skills: [] }),
      prepareWorkspace: prepare(),
      image: 'learnn/pi:1.4.0',
      stopTimeoutMs: 50,
    })
  }

  it('removes the clone once a completed job is reaped', async () => {
    const runtime = new FakeDockerRuntime()
    const p = provider(runtime)
    const { jobId } = await p.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    expect(readdirSync(root)).toHaveLength(1)
    runtime.pis.get(jobId)!.settle()
    await vi.waitFor(async () => {
      expect((await p.result(jobId)).status).toBe('completed')
      expect(runtime.running).toEqual([])
      expect(readdirSync(root)).toEqual([])
    })
  })

  it('removes the clone when a stopped job is reaped', async () => {
    const runtime = new FakeDockerRuntime()
    const p = provider(runtime)
    const { jobId } = await p.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    await p.stop(jobId)
    await vi.waitFor(() => expect(readdirSync(root)).toEqual([]))
  })

  it('fail-closed start (Docker down) leaves no clone behind', async () => {
    const runtime = new FakeDockerRuntime()
    runtime.pingError = new Error('down')
    await expect(
      provider(runtime).startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' }),
    ).rejects.toThrow(/fail-closed/)
    await vi.waitFor(() => expect(readdirSync(root)).toEqual([]))
  })

  it('isolation self-test failure leaves no clone behind', async () => {
    const runtime = new FakeDockerRuntime()
    runtime.tamper = r => ({ ...r, networkMode: 'bridge' })
    await expect(
      provider(runtime).startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' }),
    ).rejects.toThrow(/self-test/)
    await vi.waitFor(() => expect(readdirSync(root)).toEqual([]))
  })
})

it('R179-01 keeps the grant out of both clone commands and in-progress Git config', async () => {
  const configs: string[] = []
  const urls: string[] = []
  const inspectClone: GitRunner = async (args, cwd, env) => {
    if (args[0] !== 'clone') return nodeGitRunner(args, cwd)
    const dir = args.at(-1)!
    const url = args.at(-2)!
    urls.push(url)
    const config = new Map(
      Array.from({ length: Number(env?.['GIT_CONFIG_COUNT']) }, (_, index) => [
        env?.[`GIT_CONFIG_KEY_${index}`],
        env?.[`GIT_CONFIG_VALUE_${index}`],
      ]),
    )
    expect(config.get('credential.helper')).toBe('')
    expect(config.get(`http.${CLEAN_URL}.followRedirects`)).toBe('false')
    expect(config.get(`http.${CLEAN_URL}.extraHeader`)).toBe(
      `Authorization: Basic ${Buffer.from(`x-access-token:${SECRET}`).toString('base64')}`,
    )
    const result = await nodeGitRunner([...args.slice(0, -2), pathToFileURL(source).href, dir], cwd)
    await nodeGitRunner(['remote', 'set-url', 'origin', url], dir)
    configs.push(
      readFileSync(join(dir, args.includes('--bare') ? 'config' : '.git/config'), 'utf8'),
    )
    return result
  }
  await loadSkillSnapshot(AUTH_URL, inspectClone)
  await gitWorkspace({ root, cloneUrl: () => AUTH_URL, branch: 'main', git: inspectClone })(
    'o/r',
    commit,
  )
  expect(urls).toEqual([CLEAN_URL, CLEAN_URL])
  expect(configs).toHaveLength(2)
  for (const config of configs) expect(config).not.toContain(SECRET)
})

it('R179-01 drops credential-bearing stderr on a workspace clone failure', async () => {
  const fail: GitRunner = async () => ({ exitCode: 1, stdout: '', stderr: AUTH_URL })
  const workspace = gitWorkspace({ root, cloneUrl: () => AUTH_URL, branch: 'main', git: fail })
  const failure: unknown = await workspace('o/r', commit).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(Error)
  expect(String(failure)).not.toContain(SECRET)
  expect(JSON.stringify(failure)).not.toContain(SECRET)
})

it('R179-01 still scrubs userinfo from legacy workspace remotes', async () => {
  const legacyUrl = AUTH_URL.replace('https:', 'http:')
  const legacy: GitRunner = async (args, cwd) => {
    if (args[0] !== 'clone') return nodeGitRunner(args, cwd)
    const dir = args.at(-1)!
    const result = await nodeGitRunner(
      args.map(arg => (arg === legacyUrl ? pathToFileURL(source).href : arg)),
      cwd,
    )
    await nodeGitRunner(['remote', 'set-url', 'origin', legacyUrl], dir)
    return result
  }
  const workspace = gitWorkspace({ root, cloneUrl: () => legacyUrl, branch: 'main', git: legacy })
  const checkout = await workspace('o/r', commit)
  expect(sh(['remote', 'get-url', 'origin'], checkout)).toBe('http://github.com/o/r.git')
})
