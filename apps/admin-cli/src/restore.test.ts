import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FakeReplica } from '@learnn/storage-sqlite'
import { run } from './index.js'
import { litestreamReplica } from './litestream.js'
import type { Deps } from './probes.js'

const dbPath = () => join(mkdtempSync(join(tmpdir(), 'agent-restore-')), 'app.db')
const env = (path: string): NodeJS.ProcessEnv => ({
  SLACK_BOT_TOKEN: 'xoxb-secret',
  SLACK_APP_TOKEN: 'xapp-secret',
  SLACK_SIGNING_SECRET: 'sign-secret',
  SLACK_BOT_USER_ID: 'U1',
  SLACK_BOT_NAME: 'bot',
  ANTHROPIC_API_KEY: 'sk-secret',
  ANTHROPIC_MODEL: 'm',
  LEARNN_TAG_CHANNEL_ID: 'C1',
  LEARNN_TAG_REPO: 'org/repo',
  GITHUB_TOKEN: 'ghp-secret',
  DB_PATH: path,
  SANDBOX_PROVIDER: 'managed-agents',
})
const deps = (path: string, replica?: FakeReplica, tick = [0, 2500]): Deps => ({
  env: env(path),
  fetch: async () => ({ status: 200, json: async () => ({}) }),
  ...(replica ? { replica } : {}),
  clock: () => tick.shift() ?? 0,
})
const point = { id: 'gen1', at: new Date('2026-01-01T00:00:00Z') }

describe('agent restore', () => {
  it('restores, verifies the database answers and prints the measured time', async () => {
    const path = dbPath()
    const r = await run(['restore'], deps(path, new FakeReplica({ points: [point], rows: ['x'] })))
    expect(r.code).toBe(0)
    expect(r.output).toContain('restored from gen1')
    expect(r.output).toContain('elapsed 2.5 s')
    expect(r.output).toContain('RTO 4 h: met')
    expect(existsSync(path)).toBe(true)
  })

  it('exits non-zero without a replica configured', async () => {
    const r = await run(['restore'], deps(dbPath()))
    expect(r.code).toBe(1)
    expect(r.output).toContain('LITESTREAM_CONFIG')
  })

  it('refuses a non-empty host', async () => {
    const path = dbPath()
    writeFileSync(path, 'existing')
    const r = await run(['restore'], deps(path, new FakeReplica({ points: [point] })))
    expect(r.code).toBe(1)
    expect(r.output).toContain('already exists')
  })

  it('exits non-zero when the replica is empty', async () => {
    const r = await run(['restore'], deps(dbPath(), new FakeReplica({ points: [] })))
    expect(r.code).toBe(1)
    expect(r.output).toContain('no replica point available')
  })

  it('rejects extra arguments', async () => {
    const r = await run(['restore', '--force'], deps(dbPath()))
    expect(r.code).toBe(2)
  })
})

describe('litestreamReplica (Litestream v0.5 CLI)', () => {
  const table = [
    'level  min_txid          max_txid          size   created',
    '0      0000000000000001  0000000000000003  4096   2026-01-01T00:10:00.000Z',
    '0      0000000000000004  000000000000000a  2048   2026-01-02T00:30:00.000Z',
  ].join('\n')

  it('lists restore points from `litestream ltx`', async () => {
    const calls: string[][] = []
    const port = litestreamReplica({
      config: '/etc/litestream.yml',
      dbPath: '/data/app.db',
      exec: async args => (calls.push([...args]), table),
    })
    const pts = await port.points()
    expect(calls[0]).toEqual([
      'ltx',
      '-config',
      '/etc/litestream.yml',
      '-level',
      'all',
      '/data/app.db',
    ])
    expect(pts.map(p => [p.id, p.at.toISOString()])).toEqual([
      ['000000000000000a', '2026-01-02T00:30:00.000Z'],
    ])
  })

  it('idle primary: only compacted levels remain, newest point still found (-level all)', async () => {
    const real = [
      'level  min_txid          max_txid          size   created',
      '1      0000000000000001  0000000000000003  4096   2026-01-01T00:10:00Z',
      '1      0000000000000004  000000000000000a  2048   2026-01-02T00:30:05Z',
      '2      0000000000000001  0000000000000003  4096   2026-01-01T00:10:00Z',
      '9      0000000000000001  000000000000000a  8192   2026-01-02T00:30:05Z',
    ].join('\n')
    const calls: string[][] = []
    const port = litestreamReplica({
      config: '/c.yml',
      dbPath: '/data/app.db',
      exec: async args => (
        calls.push([...args]),
        args.includes('all') ? real : table.split('\n')[0]!
      ),
    })
    const pts = await port.points()
    expect(calls[0]).toEqual(['ltx', '-config', '/c.yml', '-level', 'all', '/data/app.db'])
    expect(pts).toHaveLength(1)
    expect([pts[0]!.id, pts[0]!.at.toISOString()]).toEqual([
      '000000000000000a',
      '2026-01-02T00:30:05.000Z',
    ])
  })

  it('restores one txid to the target path', async () => {
    const calls: string[][] = []
    const port = litestreamReplica({
      config: '/c.yml',
      dbPath: '/data/app.db',
      exec: async args => (calls.push([...args]), ''),
    })
    await port.fetch({ id: '000000000000000a', at: new Date() }, '/tmp/x.restoring')
    expect(calls[0]).toEqual([
      'restore',
      '-config',
      '/c.yml',
      '-txid',
      '000000000000000a',
      '-o',
      '/tmp/x.restoring',
      '/data/app.db',
    ])
  })
})
