import { describe, it, expect, vi } from 'vitest'
import { mkdtemp, rmdir } from 'node:fs/promises'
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
        Config: { User: '10001:10001', Env: ['HOME=/tmp'] },
        HostConfig: {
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

describe('NodeDockerRuntime', () => {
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
