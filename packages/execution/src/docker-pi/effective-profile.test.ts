import { describe, expect, it, vi } from 'vitest'
import { FakePiRpc, fakeProxySockets } from '../test-utils/fake-pi-rpc.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { NodeDockerRuntime } from './node-docker-runtime.js'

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

function inspectJson(env: string[], mounts: unknown, healthcheck?: unknown) {
  const raw = {
    Config: {
      Healthcheck: healthcheck,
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
  return JSON.stringify([raw])
}

const containerId = 'created-job-37'
const inspect = ['inspect', containerId]
const idle = ['start', containerId]
const remove = ['rm', '--force', containerId]
const accepted = [
  inspect,
  idle,
  inspect,
  ['verify', containerId],
  ['attach', containerId, ...spec.command],
]

function inspectedJob(...inspections: string[]) {
  const events: string[][] = []
  let createArgs: readonly string[] = []
  const runtime = new NodeDockerRuntime(async args => {
    switch (args[0]) {
      case 'version':
        return '28'
      case 'create':
        createArgs = args
        return containerId
      case 'inspect':
        events.push([...args])
        return inspections.shift() ?? ''
      default:
        events.push([...args])
        return ''
    }
  })
  vi.spyOn(runtime, 'verifyIsolation').mockImplementation(async id => {
    events.push(['verify', id])
  })
  vi.spyOn(runtime, 'attach').mockImplementation(async (id, command) => {
    events.push(['attach', id, ...command])
    return new FakePiRpc()
  })
  return {
    events,
    createArgs: () => createArgs,
    start: () => new DockerLifecycle(runtime).start(spec),
  }
}

async function expectRefused(env: string[], mounts: unknown, detail: string) {
  const job = inspectedJob(inspectJson(env, mounts))
  await expect(job.start()).rejects.toMatchObject({
    reason: 'self-test-failed',
    message: `fail-closed (self-test-failed): ${detail}`,
  })
  expect(job.events).toEqual([inspect, remove])
}

describe('effective Docker sandbox profile', () => {
  it('accepts the workspace bind and approved environment in inspect', async () => {
    const json = inspectJson([path, home], configuredMounts)
    const job = inspectedJob(json, json)
    await job.start()
    expect(job.events).toEqual(accepted)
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

const disabled = { Test: ['NONE'] }
const active = { Test: ['CMD', 'true'] }

function healthcheckJob(before: unknown, after: unknown = before) {
  return inspectedJob(
    inspectJson([home], configuredMounts, before),
    inspectJson([home], configuredMounts, after),
  )
}

describe('effective image healthcheck', () => {
  it('hc-create disables the inherited healthcheck before the requested image', async () => {
    const job = healthcheckJob(undefined)
    await job.start()
    const args = job.createArgs()
    // Pin the first option so a flag-looking value cannot satisfy this check.
    expect(args.slice(0, 2)).toEqual(['create', '--no-healthcheck'])
    expect(args.filter(arg => arg.startsWith('--no-healthcheck'))).toEqual(['--no-healthcheck'])
    expect(args.slice(-3)).toEqual([spec.image, '-e', 'setInterval(() => {}, 60000)'])
  })

  it.each([
    ['hc-absent', undefined],
    ['hc-null', null],
    ['hc-disabled', disabled],
  ] as const)('%s permits the approved bootstrap', async (_id, healthcheck) => {
    const job = healthcheckJob(healthcheck)
    await expect(job.start()).resolves.toMatchObject({ id: containerId })
    expect(job.events).toEqual(accepted)
  })

  it.each([
    ['hc-exec', active],
    ['hc-shell', { Test: ['CMD-SHELL', 'true'] }],
    ['hc-unknown', { Test: ['UNKNOWN'] }],
    ['hc-missing-test', {}],
    ['hc-test-null', { Test: null }],
    ['hc-empty-test', { Test: [] }],
    ['hc-scalar-test', { Test: 'NONE' }],
    ['hc-object-test', { Test: { 0: 'NONE' } }],
    ['hc-nonstring', { Test: [0] }],
    ['hc-none-extra', { Test: ['NONE', 'extra'] }],
    ['hc-outer-string', 'NONE'],
    ['hc-outer-array', ['NONE']],
    ['hc-outer-false', false],
    ['hc-outer-zero', 0],
  ] as const)('%s refuses the effective healthcheck before idle', async (_id, healthcheck) => {
    const job = healthcheckJob(healthcheck)
    await expect(job.start()).rejects.toMatchObject({
      name: 'FailClosedError',
      reason: 'self-test-failed',
    })
    expect(job.events).toEqual([inspect, remove])
  })

  it('hc-post-idle removes the container if the second inspection reports CMD', async () => {
    const job = healthcheckJob(disabled, active)
    await expect(job.start()).rejects.toMatchObject({
      name: 'FailClosedError',
      reason: 'self-test-failed',
    })
    expect(job.events).toEqual([inspect, idle, inspect, remove])
  })

  it('hc-invalid-json handles a parse error inside the cleanup boundary', async () => {
    const job = inspectedJob('{')
    await expect(job.start()).rejects.toMatchObject({
      name: 'FailClosedError',
      reason: 'self-test-failed',
    })
    expect(job.events).toEqual([inspect, remove])
  })
})
