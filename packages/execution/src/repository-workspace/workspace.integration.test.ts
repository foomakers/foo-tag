import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitLocalCopy, PathNotInRepositoryError } from './git-local-copy.js'
import { nodeGitRunner, git, gitTransport, type GitRunner } from './git-runner.js'

/**
 * Integration proof of the Repository Workspace against REAL git on a small
 * local test repository (no network, no external account): clone a fresh copy
 * (AC-2), read files read-only (AC-1, AC-3), answer a missing path gracefully
 * (AC-5), and refresh to a new commit before reading the updated file (AC-2).
 */
const temps: string[] = []
afterEach(async () => {
  for (const t of temps.splice(0)) await rm(t, { recursive: true, force: true })
})
async function tmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

async function commitAll(remote: string, message: string): Promise<string> {
  await git(nodeGitRunner, ['add', '-A'], remote)
  await git(nodeGitRunner, ['commit', '-m', message], remote)
  return git(nodeGitRunner, ['rev-parse', 'HEAD'], remote)
}

async function makeRemote(): Promise<string> {
  const remote = await tmp('ws-remote-')
  await git(nodeGitRunner, ['init', '-b', 'main'], remote)
  await git(nodeGitRunner, ['config', 'user.email', 'test@learnn.test'], remote)
  await git(nodeGitRunner, ['config', 'user.name', 'Test'], remote)
  await git(nodeGitRunner, ['config', 'commit.gpgsign', 'false'], remote)
  await writeFile(join(remote, 'README.md'), '# foo-tag\nGrounded answers.', 'utf8')
  await writeFile(join(remote, 'AGENTS.md'), 'Agent rules.', 'utf8')
  return remote
}

describe('Repository Workspace integration (real git)', () => {
  it('clones a fresh copy and reads files read-only, with graceful missing-path', async () => {
    const remote = await makeRemote()
    const head = await commitAll(remote, 'initial')
    const dir = join(await tmp('ws-clone-'), 'copy')

    const copy = await GitLocalCopy.open({ dir, cloneUrl: remote, branch: 'main' })
    expect(copy.recordedCommit()).toBeNull() // AC-2: missing before clone

    await copy.refresh(head) // AC-2: clone/refresh at the recorded commit
    expect(copy.recordedCommit()).toBe(head)
    expect(await copy.readFile('README.md')).toContain('Grounded answers.') // AC-1/AC-3
    expect(await copy.readFile('AGENTS.md')).toBe('Agent rules.')

    await expect(copy.readFile('src/nope.ts')).rejects.toBeInstanceOf(PathNotInRepositoryError) // AC-5
  })

  it('refreshes an existing copy to a new commit before reading the updated file (AC-2)', async () => {
    const remote = await makeRemote()
    const head1 = await commitAll(remote, 'initial')
    const dir = join(await tmp('ws-clone2-'), 'copy')

    const copy = await GitLocalCopy.open({ dir, cloneUrl: remote, branch: 'main' })
    await copy.refresh(head1)
    expect(await copy.readFile('README.md')).toContain('Grounded answers.')

    await writeFile(join(remote, 'README.md'), '# foo-tag\nUpdated content.', 'utf8')
    const head2 = await commitAll(remote, 'update readme')
    expect(head2).not.toBe(head1)

    const reopened = await GitLocalCopy.open({ dir, cloneUrl: remote, branch: 'main' })
    expect(reopened.recordedCommit()).toBe(head1) // seeded from the existing clone
    await reopened.refresh(head2)
    expect(reopened.recordedCommit()).toBe(head2)
    expect(await reopened.readFile('README.md')).toContain('Updated content.')
  })
})

it.each(['GLOBAL', 'SYSTEM'])('disables host Trace2 from %s config (R179-01)', async scope => {
  const dir = await tmp('ws-trace-')
  const config = join(dir, 'gitconfig')
  await writeFile(
    config,
    [
      '[trace2]',
      ...['normal', 'event', 'perf'].map(target => `  ${target}Target = ${join(dir, target)}`),
    ].join('\n'),
  )
  const run: GitRunner = (args, cwd, env) =>
    nodeGitRunner(args, cwd, {
      ...env,
      GIT_CONFIG_GLOBAL: scope === 'GLOBAL' ? config : '/dev/null',
      GIT_CONFIG_SYSTEM: scope === 'SYSTEM' ? config : '/dev/null',
      GIT_CONFIG_NOSYSTEM: '0',
    })
  const transport = gitTransport('https://fixture:placeholder@example.invalid/repo', run)

  await git(transport.run, ['version'], dir)

  expect(await readdir(dir)).toEqual(['gitconfig'])
})
