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
export type GitRunner = (args: string[], cwd?: string) => Promise<GitResult>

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

/** Real git runner over `node:child_process`. */
export const nodeGitRunner: GitRunner = (args, cwd) =>
  new Promise<GitResult>(resolve => {
    execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const exitCode =
        error && typeof (error as { code?: unknown }).code === 'number'
          ? ((error as { code: number }).code ?? 1)
          : error
            ? 1
            : 0
      resolve({ exitCode, stdout: String(stdout), stderr: String(stderr) })
    })
  })

/** Run git, raising `GitCommandError` on a non-zero exit; returns trimmed stdout. */
export async function git(runner: GitRunner, args: string[], cwd?: string): Promise<string> {
  const result = await runner(args, cwd)
  if (result.exitCode !== 0) throw new GitCommandError(args, result.exitCode, result.stderr)
  return result.stdout.trim()
}
