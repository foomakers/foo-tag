import { expect, it } from 'vitest'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { DockerLifecycle, type ContainerSpec } from './docker-lifecycle.js'

const spec = {
  purpose: 'personal-workspace',
  workspaceDir: '/jobs/fixture',
  image: 'sha256:' + 'a'.repeat(64),
  sockets: [],
  trustedHome: '/private/provider',
  command: ['node', '-e', 'process.stdin.resume()'],
} satisfies ContainerSpec

it('creates an offline workspace with no access to credential or organization proxies', async () => {
  const runtime = new FakeDockerRuntime()
  const { id } = await new DockerLifecycle(runtime).start(spec)
  const args = runtime.created[0]?.args ?? []
  expect(args).toEqual(expect.arrayContaining(['--network', 'none', '--pull=never']))
  expect(args.filter(arg => arg.startsWith('type=bind'))).toEqual([
    'type=bind,src=/jobs/fixture,dst=/workspace,bind-recursive=disabled',
  ])
  expect(runtime.commands.get(id)).toEqual(spec.command)
})

it.each([
  { image: 'mutable:latest' },
  { sockets: [{ hostPath: '/proxy/model.sock', containerPath: '/run/model.sock' }] },
  { pluginsDir: '/private/plugins' },
  { trustedHome: '/jobs/fixture/credentials' },
  { trustedHome: '/jobs' },
  { trustedHome: '/private/provider/../provider' },
])('refuses unsafe workspace startup before creating a container (%j)', async change => {
  const runtime = new FakeDockerRuntime()
  const bad = { ...spec, ...change } as ContainerSpec
  await expect(new DockerLifecycle(runtime).start(bad)).rejects.toMatchObject({
    reason: 'unsafe-spec',
  })
  expect(runtime.created).toEqual([])
})

it.each([
  { binds: ['/private/provider:/credentials:ro'] },
  { env: ['HOME=/tmp', 'ACCESS_TOKEN=fake-access-token'] },
  { networkMode: 'bridge' },
])('reaps a workspace that fails profile checks before attaching (%j)', async change => {
  const runtime = new FakeDockerRuntime()
  runtime.tamper = facts => ({ ...facts, ...change })
  await expect(new DockerLifecycle(runtime).start(spec)).rejects.toMatchObject({
    reason: 'self-test-failed',
  })
  expect(runtime.running).toEqual([])
  expect(runtime.commands.size).toBe(0)
})
