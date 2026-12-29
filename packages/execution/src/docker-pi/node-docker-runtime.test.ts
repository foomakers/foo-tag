import { describe, it, expect, vi } from 'vitest'
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { NodeDockerRuntime, parseInspect, splitLines } from './node-docker-runtime.js'

describe('splitLines', () => {
  it('splits on LF only, strips CR, keeps U+2028 inside a record', async () => {
    const chunks = Readable.from(['{"a":1}\r\n{"b":"x\u2028', 'y"}\ntail'])
    const out: string[] = []
    for await (const l of splitLines(chunks)) out.push(l)
    expect(out).toEqual(['{"a":1}', '{"b":"x\u2028y"}', 'tail'])
  })
})

describe('parseInspect', () => {
  it('maps docker inspect JSON', () => {
    const json = JSON.stringify([
      {
        Mounts: [{ Type: 'bind', Source: '/a', Destination: '/b', RW: true }],
        Config: {
          User: '10001:10001',
          Env: ['HOME=/tmp'],
          Entrypoint: ['node'],
          Cmd: ['-e', 'setInterval(() => {}, 60000)'],
        },
        HostConfig: {
          Privileged: false,
          Tmpfs: { '/tmp': '' },
          NetworkMode: 'none',
          ReadonlyRootfs: true,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          Memory: 5,
          PidsLimit: 7,
          NanoCpus: 1e9,
          Binds: ['/a:/b:rw'],
        },
      },
    ])
    expect(parseInspect(json)).toEqual({
      unsafeSettings: [],
      networkMode: 'none',
      readonlyRootfs: true,
      capDrop: ['ALL'],
      securityOpt: ['no-new-privileges'],
      user: '10001:10001',
      memoryBytes: 5,
      pidsLimit: 7,
      nanoCpus: 1e9,
      binds: ['/a:/b:rw'],
      env: ['HOME=/tmp'],
    })
  })

  it('treats missing/null limits as unset (so the self-test fails them)', () => {
    const c = parseInspect('[{"HostConfig":{"PidsLimit":null,"CapDrop":null}}]')
    expect(c).toMatchObject({ pidsLimit: 0, capDrop: [], readonlyRootfs: false, networkMode: '' })
  })
})

describe('inspect fail-closed fields', () => {
  const valid = {
    Config: { Env: [], Entrypoint: ['node'], Cmd: ['-e', 'setInterval(() => {}, 60000)'] },
    HostConfig: { Privileged: false, Tmpfs: { '/tmp': '' } },
    Mounts: [],
  }
  it.each([
    ['privileged', { Privileged: true }],
    ['added capabilities', { CapAdd: ['SYS_ADMIN'] }],
    ['extra tmpfs', { Tmpfs: { '/tmp': '', '/data': '' } }],
    ['host PID namespace', { PidMode: 'host' }],
    ['devices', { Devices: [{ PathOnHost: '/dev/test' }] }],
  ])('refuses %s', (_name, patch) => {
    const raw = { ...valid, HostConfig: { ...valid.HostConfig, ...patch } }
    expect(parseInspect(JSON.stringify([raw])).unsafeSettings.length).toBeGreaterThan(0)
  })
  it('refuses an unverified bootstrap command or absent environment', () => {
    const raw = { ...valid, Config: {} }
    expect(parseInspect(JSON.stringify([raw])).unsafeSettings).toEqual(
      expect.arrayContaining([
        'unverified entrypoint',
        'unverified command',
        'missing environment',
      ]),
    )
  })
  it('accepts verified bootstrap settings', () => {
    expect(parseInspect(JSON.stringify([valid])).unsafeSettings).toEqual([])
  })
})

describe('NodeDockerRuntime', () => {
  it('r3-4 treats an already removed container as gone and propagates daemon failures', async () => {
    const runtime = new NodeDockerRuntime(async args => {
      if (args.at(-1) === 'gone')
        throw new Error('Error response from daemon: No such container: gone')
      throw new Error('daemon unavailable')
    })
    await expect(runtime.remove('gone')).resolves.toBeUndefined()
    await expect(runtime.remove('live')).rejects.toThrow('daemon unavailable')
  })

  it('waits for the job executable and preserves its first output record', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'stub-engine-'))
    // Run only the launch wrapper against harmless local Node fixtures.
    const stub = `#!${process.execPath}
      const args = process.argv.slice(2)
      if (JSON.stringify(args.slice(0, 4)) !== '["exec","-i","job","node"]') process.exit(2)
      const child = require('node:child_process').spawnSync(process.execPath, args.slice(4), { stdio: 'inherit' })
      process.exit(child.status ?? 1)
    `
    await writeFile(join(bin, 'docker'), stub, { mode: 0o700 })
    vi.stubEnv('PATH', bin)
    try {
      const runtime = new NodeDockerRuntime()
      const stream = await runtime.attach('job', [process.execPath, '-e', "console.log('first')"])
      const output = []
      for await (const line of stream.lines) output.push(line)
      expect(output).toEqual(['first'])
      await expect(runtime.attach('job', ['missing-fixture'])).rejects.toThrow('did not start')
    } finally {
      vi.unstubAllEnvs()
      await rm(bin, { recursive: true, force: true })
    }
  })

  it('rejects a missing Docker executable', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'no-engine-'))
    vi.stubEnv('PATH', empty)
    try {
      await expect(new NodeDockerRuntime().ping()).rejects.toThrow(/ENOENT/)
    } finally {
      vi.unstubAllEnvs()
      await rmdir(empty)
    }
  })

  it('requires a server version before creating a container', async () => {
    await expect(new NodeDockerRuntime(async () => '').ping()).rejects.toThrow(/server version/)
  })

  it('drives the docker CLI through the injected exec', async () => {
    const calls: string[][] = []
    const rt = new NodeDockerRuntime(async args => {
      calls.push([...args])
      return args[0] === 'create' ? 'abc123\n' : '28.0.0'
    })
    await rt.ping()
    expect(await rt.create(['create', 'img'])).toBe('abc123')
    await rt.remove('abc123')
    expect(calls.map(c => c[0])).toEqual(['version', 'create', 'rm'])
    expect(calls[2]).toEqual(['rm', '--force', 'abc123'])
  })
})

it('quiesce ends every process of the container but its first; none left is fine', async () => {
  const exec = vi.fn(async (_args: readonly string[]) => '')
  await new NodeDockerRuntime(exec).quiesce('box')
  const args = exec.mock.calls[0]![0]
  expect(args.slice(0, 6)).toEqual(['exec', '--workdir', '/', 'box', 'node', '-e'])
  // Runs against a stub: the real call would end every process of this user.
  const outcome = (code?: string) => {
    const kill = vi.fn(() => {
      if (code) throw Object.assign(new Error(code), { code })
    })
    const run = () => new Function('process', args[6]!)({ kill })
    return { kill, run }
  }
  const { kill, run } = outcome()
  run()
  expect(kill).toHaveBeenCalledExactlyOnceWith(-1, 'SIGKILL')
  expect(outcome('ESRCH').run).not.toThrow()
  expect(outcome('EPERM').run).toThrow('EPERM')
})
