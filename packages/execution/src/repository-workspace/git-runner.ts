import { execFile } from 'node:child_process'

/** Result of one git invocation. */
export interface GitResult {
  exitCode: number
  stdout: string
  stderr: string
}

/**
 * Runs a single git command and returns its result. Injected so unit tests use a
 * fake and the integration test uses real git. The command is always `git` with
 * an explicit argv (never a shell string): repository content never reaches a
 * shell, and nothing in the repository is ever executed (AC-3 read-only).
 */
export type GitRunner = (
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
) => Promise<GitResult>

/** Thrown when a git command exits non-zero — the input to #10's refresh-failure path (AC-4). */
export class GitCommandError extends Error {
  constructor(
    readonly args: string[],
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(`git ${args.join(' ')} failed (exit ${exitCode})`)
    this.name = 'GitCommandError'
  }
}

function runGit(args: string[], cwd?: string, env?: NodeJS.ProcessEnv, input?: Buffer) {
  return new Promise<{ exitCode: number; stdout: Buffer; stderr: string }>(resolve => {
    const options = { cwd, env, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' as const }
    const child = execFile('git', args, options, (error, stdout, stderr) => {
      const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ exitCode, stdout, stderr: stderr.toString() })
    })
    child.stdin?.on('error', () => child.kill()).end(input)
  })
}

/** Real git runner over `node:child_process`. */
export const nodeGitRunner: GitRunner = async (args, cwd, env) => {
  const result = await runGit(args, cwd, env)
  return { ...result, stdout: result.stdout.toString() }
}

/** Preserve raw path lists and patch bytes, including trailing newlines. */
export async function gitBytes(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  input?: Buffer,
) {
  const result = await runGit(args, cwd, env, input)
  if (result.exitCode !== 0) throw new GitCommandError(args, result.exitCode, result.stderr)
  return result.stdout
}

/** Run git, raising `GitCommandError` on a non-zero exit; returns trimmed stdout. */
export async function git(runner: GitRunner, args: string[], cwd?: string): Promise<string> {
  const result = await runner(args, cwd)
  if (result.exitCode !== 0) throw new GitCommandError(args, result.exitCode, result.stderr)
  return result.stdout.trim()
}

/** Keep HTTPS credentials out of argv and repository config, even during a clone. */
export function gitTransport(source: string, runner: GitRunner) {
  const url = URL.canParse(source) ? new URL(source) : undefined
  if (url?.protocol !== 'https:' || !url.password) return { url: source, run: runner }
  const credentials = Buffer.from(
    `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`,
  ).toString('base64')
  url.username = ''
  url.password = ''

  const run: GitRunner = async (args, cwd) => {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    for (const key of Object.keys(env)) {
      if (key.startsWith('GIT_TRACE') || key === 'GIT_CURL_VERBOSE') delete env[key]
    }
    // Explicitly override Trace2 targets configured by the host.
    env['GIT_TRACE2'] = env['GIT_TRACE2_EVENT'] = env['GIT_TRACE2_PERF'] = '0'
    const header = `http.${url.href}.extraHeader`
    const config = [
      ['credential.helper', ''],
      [`http.${url.href}.followRedirects`, 'false'],
      [header, ''],
      [header, `Authorization: Basic ${credentials}`],
    ] as const
    const offset = Number(env['GIT_CONFIG_COUNT'] ?? 0)
    env['GIT_CONFIG_COUNT'] = String(offset + config.length)
    for (const [index, [key, value]] of config.entries()) {
      env[`GIT_CONFIG_KEY_${offset + index}`] = key
      env[`GIT_CONFIG_VALUE_${offset + index}`] = value
    }
    const result = await runner(args, cwd, env)
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: '' }
  }
  return { url: url.href, run }
}
