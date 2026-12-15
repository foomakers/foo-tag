// Single-host service control: pidfile + log under <root>/var (git-ignored). No env is read or logged.
import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface DaemonDeps {
  root: string
  spawn: (args: string[], logPath: string) => number
  isAlive: (pid: number) => boolean
  kill: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void
  sleep: (ms: number) => Promise<void>
  stopTimeoutMs: number
}

const ENTRY = 'apps/service/dist/main.js'

export function realDeps(root: string): DaemonDeps {
  return {
    root,
    spawn: (args, logPath) => {
      const fd = openSync(logPath, 'a')
      const child = nodeSpawn(process.execPath, args, {
        cwd: root,
        detached: true,
        stdio: ['ignore', fd, fd],
      })
      child.unref()
      return child.pid!
    },
    isAlive: pid => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    },
    kill: (pid, signal) => process.kill(pid, signal),
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    stopTimeoutMs: 15000,
  }
}

const pidFile = (d: DaemonDeps) => join(d.root, 'var/service.pid')

function livePid(d: DaemonDeps): number | undefined {
  if (!existsSync(pidFile(d))) return undefined
  const pid = Number.parseInt(readFileSync(pidFile(d), 'utf8'), 10)
  return Number.isInteger(pid) && d.isAlive(pid) ? pid : undefined
}

export function start(d: DaemonDeps): string {
  const running = livePid(d)
  if (running) return `already running pid ${running}`
  if (!existsSync(join(d.root, ENTRY))) throw new Error(`${ENTRY} missing: run pnpm build`)
  if (!existsSync(join(d.root, '.env')))
    throw new Error('.env missing in repo root: copy .env.example')
  mkdirSync(join(d.root, 'var'), { recursive: true })
  const pid = d.spawn(['--env-file=.env', ENTRY], join(d.root, 'var/service.log'))
  writeFileSync(pidFile(d), `${pid}\n`)
  return `started pid ${pid}, log var/service.log`
}

export async function stop(d: DaemonDeps): Promise<string> {
  const pid = livePid(d)
  rmIfStale(d, pid)
  if (!pid) return 'not running'
  d.kill(pid, 'SIGTERM')
  const step = Math.max(1, Math.min(100, d.stopTimeoutMs))
  for (let waited = 0; waited < d.stopTimeoutMs && d.isAlive(pid); waited += step)
    await d.sleep(step)
  let how = 'stopped'
  if (d.isAlive(pid)) {
    d.kill(pid, 'SIGKILL')
    how = 'killed (SIGKILL after timeout)'
  }
  rmSync(pidFile(d), { force: true })
  return `${how} pid ${pid}`
}

function rmIfStale(d: DaemonDeps, pid: number | undefined): void {
  if (!pid) rmSync(pidFile(d), { force: true })
}

export function status(d: DaemonDeps): string {
  const pid = livePid(d)
  return pid ? `running pid ${pid}` : 'stopped'
}
