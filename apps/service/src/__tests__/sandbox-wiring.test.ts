import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import type { DockerPiProviderDeps } from '@learnn/execution'
import { recordingLogger } from '@learnn/session/test-utils'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { sandboxStarts } from '../sandbox-wiring.js'

const built = vi.hoisted(() => [] as DockerPiProviderDeps[])
// The provider itself needs a Docker daemon: only what it is built with is checked here.
vi.mock('@learnn/execution', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/execution')>()
  return {
    ...actual,
    createDockerPiFactory: (deps: DockerPiProviderDeps) => {
      built.push(deps)
      return actual.createDockerPiFactory(deps)
    },
  }
})

afterEach(() => vi.unstubAllEnvs())

it('mounts a repository other than the local checkout from its own clone, unless unbound', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...args], {
      cwd: dir,
      encoding: 'utf8',
    }).trim()
  git('init', '-b', 'trunk')
  git('commit', '--allow-empty', '-m', 'init')
  const socket = join(dir, 'cred.sock')
  const server = createServer().listen(socket)
  await once(server, 'listening')
  onTestFinished(() => void server.close())
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file')

  const { ports } = openSqliteStorage()
  const { provider } = sandboxStarts(
    { config: makeTestConfig(), logger: recordingLogger().logger },
    ports,
    {
      isAllowed: async repo => {
        if (repo === 'org/unknown') throw new Error('store down')
        return repo === 'org/api'
      },
      checkout: () => Promise.reject(new Error('Checkout does not match the bound repository')),
      cloneUrl: async () => pathToFileURL(dir).href,
    },
    {
      env: { PI_IMAGE: 'learnn/pi:1.4.0', PI_CREDENTIAL_PROXY_SOCKET: socket },
      githubTokens: new FakeInstallationTokenProvider({ ok: true, value: 'fixture' }),
    },
  )
  provider('C1', 'docker-pi')
  const [deps] = built
  expect(await deps?.resolveMount('org/api')).toEqual({
    commit: git('rev-parse', 'HEAD'),
    skills: [],
  })
  await expect(deps?.resolveMount('org/unbound')).rejects.toThrow('Unbound repository')
  await expect(deps?.resolveMount('org/unknown')).rejects.toThrow('store down')
  // The clone takes the repository's own default branch.
  const workspace = await deps!.prepareWorkspace('org/api', git('rev-parse', 'HEAD'))
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }))
  expect(
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim(),
  ).toBe(git('rev-parse', 'HEAD'))
})
