import { describe, expect, it, vi } from 'vitest'
import { fakeProxySockets } from '../test-utils/fake-pi-rpc.js'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { parseInspect } from './node-docker-runtime.js'

const spec = {
  image: 'learnn/pi:1.4.0',
  workspaceDir: '/jobs/fixture',
  sockets: fakeProxySockets,
  command: ['pi', '--mode', 'rpc'],
}
const workspace = {
  Type: 'bind',
  Source: spec.workspaceDir,
  Target: '/workspace',
  BindOptions: { NonRecursive: true },
}
const sockets = spec.sockets.map(s => ({
  Type: 'bind',
  Source: s.hostPath,
  Target: s.containerPath,
  ReadOnly: true,
}))
const configuredMounts = [workspace, ...sockets]
const home = 'HOME=/tmp'
const path = 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

function inspectedJob(env: string[], mounts: unknown) {
  const raw = {
    Config: {
      User: '10001:10001',
      Env: env,
      Entrypoint: ['node'],
      Cmd: ['-e', 'setInterval(() => {}, 60000)'],
    },
    HostConfig: {
      NetworkMode: 'none',
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      Memory: 1073741824,
      PidsLimit: 256,
      NanoCpus: 1e9,
      Privileged: false,
      Tmpfs: { '/tmp': '' },
      Mounts: mounts,
    },
    Mounts: [
      { Type: 'bind', Source: workspace.Source, Destination: workspace.Target, RW: true },
      ...sockets.map(s => ({ Type: s.Type, Source: s.Source, Destination: s.Target, RW: false })),
    ],
  }
  const runtime = new FakeDockerRuntime()
  vi.spyOn(runtime, 'inspect').mockResolvedValue(parseInspect(JSON.stringify([raw])))
  const startIdle = vi.spyOn(runtime, 'startIdle')
  return { runtime, startIdle, start: () => new DockerLifecycle(runtime).start(spec) }
}

async function expectRefused(env: string[], mounts: unknown, detail: string) {
  const job = inspectedJob(env, mounts)
  await expect(job.start()).rejects.toMatchObject({
    reason: 'self-test-failed',
    message: `fail-closed (self-test-failed): ${detail}`,
  })
  expect(job.startIdle).not.toHaveBeenCalled()
  expect(job.runtime.commands.size).toBe(0)
  expect(job.runtime.removed).toEqual([job.runtime.created[0]!.id])
}

describe('effective Docker sandbox profile', () => {
  it('accepts the workspace bind and approved environment in inspect', async () => {
    const job = inspectedJob([path, home], configuredMounts)
    await job.start()
    expect(job.startIdle).toHaveBeenCalledOnce()
  })

  it.each(
    [
      [home, 'HTTPS_PROXY=http://fixture.invalid'],
      [home, 'FIXTURE=example'],
      ['HOME=/fixture'],
      [home, 'PATH=/fixture'],
      [path],
      [home, home],
    ].map(env => ({ env })),
  )('rejects unapproved environment $env before idle', async ({ env }) => {
    await expectRefused(env, configuredMounts, 'unapproved environment')
  })

  it.each([
    ['missing mounts', undefined],
    ['missing options', [{ ...workspace, BindOptions: undefined }]],
    ['recursive bind', [{ ...workspace, BindOptions: { NonRecursive: false } }]],
    ['non-boolean option', [{ ...workspace, BindOptions: { NonRecursive: 'true' } }]],
    ['different source', [{ ...workspace, Source: '/jobs/other' }]],
    ['different target', [{ ...workspace, Target: '/elsewhere' }]],
    ['different mount type', [{ ...workspace, Type: 'volume' }]],
    ['ambiguous target', [workspace, { ...workspace, BindOptions: {} }]],
  ] as const)('rejects %s before idle despite a writable workspace', async (_label, mounts) => {
    await expectRefused([home], mounts && [...mounts, ...sockets], 'unverified workspace bind')
  })
})
