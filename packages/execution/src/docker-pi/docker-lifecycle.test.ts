import { fakeEgressSocket } from '../test-utils/fake-model-proxy.js'
import { fakeProxySockets } from '../test-utils/fake-pi-rpc.js'
import { describe, it, expect } from 'vitest'
import { FakeDockerRuntime } from '../test-utils/index.js'
import {
  DockerLifecycle,
  FailClosedError,
  ISOLATION_PROFILE,
  buildCreateArgs,
  type ContainerSpec,
} from './docker-lifecycle.js'

const spec: ContainerSpec = {
  image: 'learnn/pi:1.4.0',
  workspaceDir: '/data/jobs/j1',
  sockets: fakeProxySockets,
  command: ['pi', '--mode', 'rpc'],
}

describe('DockerLifecycle', () => {
  it('creates one container with the full ADR-003 profile (AC-1)', async () => {
    const runtime = new FakeDockerRuntime()
    const started = await new DockerLifecycle(runtime).start(spec)
    const args = runtime.created[0]!.args
    expect(runtime.created).toHaveLength(1)
    expect(started.id).toBe(runtime.created[0]!.id)
    expect(args).toEqual(
      expect.arrayContaining(['--network', 'none', '--read-only', '--cap-drop', 'ALL']),
    )
    expect(args).toEqual(expect.arrayContaining(['--security-opt', 'no-new-privileges']))
    expect(args).toEqual(expect.arrayContaining(['--user', ISOLATION_PROFILE.user]))
    for (const flag of ['--cpus', '--memory', '--pids-limit']) expect(args).toContain(flag)
    expect(runtime.commands.get(started.id)).toEqual(['pi', '--mode', 'rpc'])
  })

  it('mounts only the workspace (rw) and proxy sockets', () => {
    const vols = buildCreateArgs(spec).flatMap((a, i, all) => (a === '--mount' ? [all[i + 1]] : []))
    expect(vols).toEqual([
      'type=bind,src=/data/jobs/j1,dst=/workspace,bind-recursive=disabled',
      'type=bind,src=/run/cred.sock,dst=/run/cred.sock,readonly',
      'type=bind,src=/run/model.sock,dst=/run/model.sock,readonly',
    ])
  })

  it('mounts the egress socket read-only and keeps the container without a network', async () => {
    const runtime = new FakeDockerRuntime()
    const sockets = [...fakeProxySockets, fakeEgressSocket]
    const { id } = await new DockerLifecycle(runtime).start({ ...spec, sockets })
    const { args } = runtime.created[0]!
    expect(runtime.running).toEqual([id])
    expect(args[args.indexOf('--network') + 1]).toBe('none')
    expect(args.filter(a => a.startsWith('type=bind'))).toHaveLength(4)
    expect(args).toContain('type=bind,src=/host/egress.sock,dst=/run/egress-proxy.sock,readonly')
  })

  it('adds the plugin copy read-only, and fails closed when it is writable', async () => {
    const withPlugins = { ...spec, pluginsDir: '/data/plugins/j1' }
    expect(buildCreateArgs(withPlugins)).toContain(
      'type=bind,src=/data/plugins/j1,dst=/plugins,readonly,bind-recursive=disabled',
    )
    const runtime = new FakeDockerRuntime()
    runtime.tamper = real => ({
      ...real,
      binds: real.binds.map(b => b.replace('/plugins:ro', '/plugins:rw')),
    })
    await expect(new DockerLifecycle(runtime).start(withPlugins)).rejects.toMatchObject({
      reason: 'self-test-failed',
    })
    for (const pluginsDir of ['relative', spec.workspaceDir, '/var/run/docker.sock'])
      expect(() => buildCreateArgs({ ...spec, pluginsDir })).toThrow('unsafe-spec')
  })

  it('fails closed when Docker is unavailable: nothing created', async () => {
    const runtime = new FakeDockerRuntime()
    runtime.pingError = new Error('daemon down')
    await expect(new DockerLifecycle(runtime).start(spec)).rejects.toMatchObject({
      reason: 'docker-unavailable',
    })
    expect(runtime.created).toHaveLength(0)
  })

  it('fails closed on image pull / create failure', async () => {
    const runtime = new FakeDockerRuntime()
    runtime.createError = new Error('pull access denied')
    await expect(new DockerLifecycle(runtime).start(spec)).rejects.toMatchObject({
      reason: 'create-failed',
    })
    expect(runtime.running).toEqual([])
  })

  it.each([
    ['network', { networkMode: 'bridge' }],
    ['rootfs', { readonlyRootfs: false }],
    ['root user', { user: '0' }],
    ['caps', { capDrop: [] }],
    ['no-new-privileges', { securityOpt: [] }],
    ['memory limit', { memoryBytes: 0 }],
    ['pids limit', { pidsLimit: 0 }],
    ['cpu limit', { nanoCpus: 0 }],
    ['missing mounts', { binds: [] }],
    ['wrong user', { user: 'root:root' }],
    ['weakened memory limit', { memoryBytes: ISOLATION_PROFILE.memoryBytes * 2 }],
    ['extra mount', { binds: ['/var/run/docker.sock:/var/run/docker.sock'] }],
    ['secret env', { env: ['ANTHROPIC_API_KEY=x'] }],
  ])('fails closed and reaps when the self-test finds %s', async (_name, patch) => {
    const runtime = new FakeDockerRuntime()
    runtime.tamper = real => ({ ...real, ...patch })
    await expect(new DockerLifecycle(runtime).start(spec)).rejects.toMatchObject({
      reason: 'self-test-failed',
    })
    expect(runtime.running).toEqual([])
  })

  it('reaps the container when attach fails', async () => {
    const runtime = new FakeDockerRuntime()
    runtime.attachError = new Error('start failed')
    await expect(new DockerLifecycle(runtime).start(spec)).rejects.toBeInstanceOf(FailClosedError)
    expect(runtime.running).toEqual([])
  })

  it('refuses to mount the Docker socket before touching the daemon', async () => {
    const runtime = new FakeDockerRuntime()
    const bad = { ...spec, sockets: [{ hostPath: '/var/run/docker.sock', containerPath: '/s' }] }
    await expect(new DockerLifecycle(runtime).start(bad)).rejects.toMatchObject({
      reason: 'unsafe-spec',
    })
    expect(runtime.created).toHaveLength(0)
  })

  it.each(
    [
      [],
      [fakeProxySockets[0]!],
      [fakeProxySockets[0]!, fakeProxySockets[0]!],
      [...fakeProxySockets, { hostPath: '/host/extra', containerPath: '/run/extra' }],
      [fakeProxySockets[0]!, fakeEgressSocket],
      [...fakeProxySockets, fakeEgressSocket, { ...fakeEgressSocket, hostPath: '/host/second' }],
      [...fakeProxySockets, { ...fakeEgressSocket, hostPath: fakeProxySockets[1]!.hostPath }],
      [fakeProxySockets[0]!, { hostPath: 'relative', containerPath: '/run/model.sock' }],
    ].map(sockets => ({ sockets })),
  )('refuses invalid proxy bindings before creating a container', async ({ sockets }) => {
    const runtime = new FakeDockerRuntime()
    await expect(new DockerLifecycle(runtime).start({ ...spec, sockets })).rejects.toMatchObject({
      reason: 'unsafe-spec',
    })
    expect(runtime.created).toHaveLength(0)
  })

  it('checks isolation before and after starting the idle container', async () => {
    const runtime = new FakeDockerRuntime()
    let inspections = 0
    runtime.tamper = facts => (++inspections === 2 ? { ...facts, networkMode: 'bridge' } : facts)
    await expect(new DockerLifecycle(runtime).start(spec)).rejects.toThrow('network=bridge')
    expect(runtime.commands.size).toBe(0)
    expect(runtime.running).toEqual([])
  })

  it('stop reaps once and never throws', async () => {
    const runtime = new FakeDockerRuntime()
    const lifecycle = new DockerLifecycle(runtime)
    const { id } = await lifecycle.start(spec)
    await lifecycle.stop(id)
    expect(runtime.running).toEqual([])
    runtime.remove = async () => {
      throw new Error('gone')
    }
    await expect(lifecycle.stop(id)).resolves.toBeUndefined()
  })
})
