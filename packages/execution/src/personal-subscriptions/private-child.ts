import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'
import type { PrivateCodexProcess } from './codex-broker-run.js'

export interface NativeProcessOptions {
  readonly binary: string
  readonly home: string
  readonly args: readonly string[]
  readonly codexToken?: string
  readonly prompt?: string
  readonly provider: 'claude-code' | 'codex'
  readonly signal: AbortSignal
}

export type NativeProcessLauncher = (options: NativeProcessOptions) => Promise<PrivateCodexProcess>

function privateOwner(uid: number) {
  return process.getuid === undefined || uid === process.getuid()
}

async function verifyPrivatePaths(binary: string, home: string) {
  if (!isAbsolute(binary) || !isAbsolute(home)) throw new Error('Private executable refused')
  if ((await realpath(binary)) !== binary || (await realpath(home)) !== home)
    throw new Error('Private path mismatch')
  const executable = await stat(binary)
  const directory = await stat(home)
  if (
    !executable.isFile() ||
    (executable.mode & 0o022) !== 0 ||
    !directory.isDirectory() ||
    (directory.mode & 0o077) !== 0 ||
    !privateOwner(directory.uid)
  )
    throw new Error('Private path permissions refused')
}

function privateEnvironment(options: NativeProcessOptions): NodeJS.ProcessEnv {
  const common = { HOME: options.home, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' }
  if (options.provider === 'codex')
    return {
      ...common,
      CODEX_HOME: options.home,
      ...(options.codexToken ? { ACCESS_TOKEN: options.codexToken } : {}),
    }
  if (options.codexToken) throw new Error('Provider credential mismatch')
  return {
    ...common,
    CLAUDE_CONFIG_DIR: options.home,
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }
}

function sendSignal(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal)
    } catch {
      /* already stopped or wait will refuse */
    }
  }
}

function waitWithin(wait: Promise<number>, milliseconds: number) {
  return new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), milliseconds).unref()
    void wait.then(() => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

function privateChild(
  child: ChildProcessWithoutNullStreams,
  signal: AbortSignal,
): PrivateCodexProcess {
  const wait = new Promise<number>(resolve => {
    child.once('error', () => resolve(1))
    child.once('close', code => resolve(code ?? 1))
  })
  // Diagnostics may contain provider material. Drain without logging.
  child.stderr.resume()
  child.stdin.on('error', () => undefined)
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let stopping: Promise<void> | undefined
  const terminate = () => {
    stopping ??= (async () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        await wait
        return
      }
      sendSignal(child, 'SIGTERM')
      if (await waitWithin(wait, 3000)) return
      sendSignal(child, 'SIGKILL')
      if (!(await waitWithin(wait, 3000)))
        throw new Error('Private process termination unconfirmed')
    })()
    return stopping
  }
  const abort = () => {
    void terminate().catch(() => undefined)
  }
  signal.addEventListener('abort', abort, { once: true })
  void wait.then(() => signal.removeEventListener('abort', abort))
  if (signal.aborted) abort()
  return {
    lines,
    write: line => {
      child.stdin.write(line + '\n')
    },
    close: () => {
      child.stdin.end()
    },
    wait: () => wait,
    terminate,
  }
}

/** Only the trusted launcher uses this. No shell, ambient environment, inherited cwd, or logging. */
export async function spawnPrivateNativeProcess(
  options: NativeProcessOptions,
): Promise<PrivateCodexProcess> {
  await verifyPrivatePaths(options.binary, options.home)
  if (options.signal.aborted) throw new Error('Private run cancelled')
  const child = spawn(options.binary, [...options.args], {
    cwd: options.home,
    env: privateEnvironment(options),
    shell: false,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const process = privateChild(child, options.signal)
  if (options.prompt !== undefined) child.stdin.end(options.prompt)
  return process
}

export async function readPrivateBinaryVersion(
  options: Omit<NativeProcessOptions, 'args' | 'prompt' | 'codexToken'>,
  launch: NativeProcessLauncher,
) {
  const process = await launch({ ...options, args: ['--version'] })
  process.close()
  let version = ''
  try {
    for await (const line of process.lines) {
      if (version || line.length > 200) throw new Error('Private executable version refused')
      version = line.trim()
    }
    if ((await process.wait()) !== 0) throw new Error('Private executable version refused')
    return version
  } finally {
    await process.terminate()
  }
}
