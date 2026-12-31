import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import { start, status, stop, type DaemonDeps } from '../daemon.js'

let root: string
let alive: Set<number>
let signals: Array<[number, string]>
let spawned: Array<{ args: string[]; logPath: string }>
let deps: DaemonDeps

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'daemon-'))
  alive = new Set()
  signals = []
  spawned = []
  deps = {
    root,
    spawn: (args, logPath) => {
      spawned.push({ args, logPath })
      alive.add(4242)
      return 4242
    },
    isAlive: pid => alive.has(pid),
    kill: (pid, sig) => {
      signals.push([pid, sig])
      if (sig === 'SIGKILL' || !stubborn) alive.delete(pid)
    },
    sleep: async () => {},
    stopTimeoutMs: 20,
  }
  stubborn = false
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
let stubborn = false
const ready = () => {
  mkdirSync(join(root, 'apps/service/dist'), { recursive: true })
  writeFileSync(join(root, 'apps/service/dist/main.js'), '')
  writeFileSync(join(root, '.env'), 'SECRET=hunter2\n')
}

describe('start', () => {
  it('fails clearly without dist or .env', () => {
    expect(() => start(deps)).toThrow(/pnpm build/)
    mkdirSync(join(root, 'apps/service/dist'), { recursive: true })
    writeFileSync(join(root, 'apps/service/dist/main.js'), '')
    expect(() => start(deps)).toThrow(/\.env/)
  })

  it('spawns with --env-file, writes pidfile, never logs env', () => {
    ready()
    expect(start(deps)).toMatch(/started pid 4242/)
    expect(spawned[0]!.args).toEqual(['--env-file=.env', 'apps/service/dist/main.js'])
    expect(readFileSync(join(root, 'var/service.pid'), 'utf8').trim()).toBe('4242')
    expect(spawned[0]!.logPath).toBe(join(root, 'var/service.log'))
    expect(JSON.stringify(spawned)).not.toContain('hunter2')
  })

  it('is idempotent while running and replaces a stale pidfile', () => {
    ready()
    start(deps)
    expect(start(deps)).toMatch(/already running/)
    expect(spawned).toHaveLength(1)
    alive.clear()
    start(deps)
    expect(spawned).toHaveLength(2)
  })
})

describe('stop', () => {
  it('is a no-op when not running or stale', async () => {
    expect(await stop(deps)).toMatch(/not running/)
    mkdirSync(join(root, 'var'), { recursive: true })
    writeFileSync(join(root, 'var/service.pid'), '999\n')
    expect(await stop(deps)).toMatch(/not running/)
    expect(existsSync(join(root, 'var/service.pid'))).toBe(false)
    expect(signals).toEqual([])
  })

  it('sends SIGTERM and removes pidfile', async () => {
    ready()
    start(deps)
    expect(await stop(deps)).toMatch(/stopped/)
    expect(signals).toEqual([[4242, 'SIGTERM']])
    expect(existsSync(join(root, 'var/service.pid'))).toBe(false)
  })

  it('escalates to SIGKILL after the timeout', async () => {
    ready()
    start(deps)
    stubborn = true
    expect(await stop(deps)).toMatch(/killed/)
    expect(signals).toEqual([
      [4242, 'SIGTERM'],
      [4242, 'SIGKILL'],
    ])
  })
})

describe('status', () => {
  it('reports running and stopped', () => {
    expect(status(deps)).toMatch(/stopped/)
    ready()
    start(deps)
    expect(status(deps)).toMatch(/running pid 4242/)
  })
})
