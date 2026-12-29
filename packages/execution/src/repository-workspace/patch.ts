import { copyFile, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gitBytes } from './git-runner.js'

type Run = (args: string[], input?: Buffer) => Promise<Buffer>

// Keep Git's text/eol normalization, force binary hunks and disable external filters.
export const PATCH_ATTRIBUTES = '* -diff -filter -ident -working-tree-encoding'

/** The container has stopped. Only import a regular file through real directories. */
async function copyExcludes(workspace: string, dir: string) {
  const git = join(workspace, '.git')
  const info = join(git, 'info')
  const exclude = join(info, 'exclude')
  if (!(await lstat(git)).isDirectory()) throw new Error('Invalid workspace Git directory')
  try {
    if (!(await lstat(info)).isDirectory() || !(await lstat(exclude)).isFile())
      throw new Error('Invalid workspace Git exclusions')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  await copyFile(exclude, join(dir, 'info/exclude'))
}

/** Keep the index, config, hooks and new objects outside the sandbox mount. */
async function privateGit<T>(
  workspace: string,
  objects: string | undefined,
  work: (run: Run) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'footag-patch-'))
  const env = {
    PATH: process.env['PATH'],
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  }
  try {
    await gitBytes(['init', '-q', '--bare', '--template='], dir, env)
    await mkdir(join(dir, 'info'), { recursive: true })
    if (objects) await copyExcludes(workspace, dir)
    await writeFile(join(dir, 'info/attributes'), PATCH_ATTRIBUTES + '\n')
    const isolated = {
      ...env,
      GIT_DIR: dir,
      GIT_WORK_TREE: workspace,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
    }
    return await work((args, input) => gitBytes(args, workspace, isolated, input))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** gitDir is a trusted private checkout of the recorded base, never the mounted .git. */
export function capturePatch({
  workspace,
  gitDir,
  baseCommit,
}: {
  workspace: string
  gitDir: string
  baseCommit: string
}): Promise<string | null> {
  return privateGit(workspace, join(gitDir, 'objects'), async run => {
    if (!/^[0-9a-f]{40}$/.test(baseCommit)) throw new Error('Invalid patch base commit')
    await run(['read-tree', baseCommit])
    // git add skips ignored new files, but would otherwise stage tracked secrets.
    const ignored = await run(['ls-files', '-ci', '-z', '--exclude-standard'])
    if (ignored.length) await run(['update-index', '--skip-worktree', '-z', '--stdin'], ignored)
    await run(['add', '--all', '--', '.', ':(exclude,glob)**/.env*', ':(exclude,glob)**/.env*/**'])
    const staged = await run(['ls-files', '--stage', '-z'])
    if (/(^|\0)160000 /.test(staged.toString('latin1')))
      throw new Error('Cannot save nested repositories')
    const patch = await run([
      'diff',
      '--cached',
      '--binary',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      baseCommit,
      '--',
    ])
    return patch.length ? patch.toString() : null
  })
}

/** Apply only on a fresh checkout at the recorded commit, before mounting it. */
export async function applyPatch(workspace: string, patch: string): Promise<void> {
  await privateGit(workspace, undefined, run =>
    run(['apply', '--binary', '--whitespace=nowarn', '-'], Buffer.from(patch)),
  )
}
