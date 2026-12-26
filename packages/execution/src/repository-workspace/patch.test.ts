import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, expect, it } from 'vitest'

let root: string
let workspace: string
let base: string
let baseCommit: string

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    {
      cwd,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      encoding: 'utf8',
    },
  ).trim()
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'patch-'))
  base = join(root, 'base')
  workspace = join(root, 'workspace')
  git(root, 'init', '-q', '-b', 'main', base)
  writeFileSync(join(base, '.gitignore'), '*.log\ncache/\n')
  for (const path of ['a.txt', 'old', '.env', 'tracked.log'])
    writeFileSync(join(base, path), 'base\n')
  git(base, 'add', '-f', '.')
  git(base, 'commit', '-qm', 'base')
  baseCommit = git(base, 'rev-parse', 'HEAD')
  git(root, 'clone', '-q', '--no-local', base, workspace)
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

async function capture() {
  const { capturePatch } = await import('./patch.js')
  return capturePatch({ workspace, gitDir: join(base, '.git'), baseCommit })
}

it('restores local commits, edits, deletions and new files byte-for-byte on the base', async () => {
  writeFileSync(join(workspace, 'committed'), 'local')
  git(workspace, 'add', 'committed')
  git(workspace, 'commit', '-qm', 'local')
  const text = Buffer.from([0xff, 0x61, 0x20, 0x0a])
  const binary = Buffer.from([0, 255, 128, 1])
  writeFileSync(join(workspace, 'a.txt'), text)
  writeFileSync(join(workspace, 'new file.bin'), binary)
  rmSync(join(workspace, 'old'))
  writeFileSync(join(workspace, '.env'), 'secret')
  writeFileSync(join(workspace, 'debug.log'), 'ignored')

  const patch = await capture()
  assert.isString(patch)
  const restored = join(root, 'restored')
  git(root, 'clone', '-q', base, restored)
  const { applyPatch } = await import('./patch.js')
  await applyPatch(restored, patch)
  expect(readFileSync(join(restored, 'committed'), 'utf8')).toBe('local')
  expect(readFileSync(join(restored, 'a.txt'))).toEqual(text)
  expect(readFileSync(join(restored, 'new file.bin'))).toEqual(binary)
  expect(existsSync(join(restored, 'old'))).toBe(false)
  expect(readFileSync(join(restored, '.env'), 'utf8')).toBe('base\n')
  expect(existsSync(join(restored, 'debug.log'))).toBe(false)
  await expect(applyPatch(restored, patch)).rejects.toThrow()
})

it('skips clean trees and excluded changes, including tracked files and nested .env*', async () => {
  expect(await capture()).toBeNull()
  mkdirSync(join(workspace, 'src'))
  mkdirSync(join(workspace, 'cache'))
  for (const path of ['.env', 'src/.env.local', 'src/.envrc', 'tracked.log', 'cache/build']) {
    writeFileSync(join(workspace, path), 'secret')
  }
  expect(await capture()).toBeNull()
})

it('ignores workspace git config, hooks and filters during capture', async () => {
  const marker = join(root, 'ran')
  const hook = join(workspace, '.git/hooks/post-index-change')
  writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 })
  git(workspace, 'config', 'filter.probe.clean', `touch "${marker}" && cat`)
  git(workspace, 'config', 'diff.external', `touch "${marker}"`)
  writeFileSync(join(workspace, '.gitattributes'), '*.txt filter=probe\n')
  writeFileSync(join(workspace, 'a.txt'), 'changed')
  expect(await capture()).toBeTypeOf('string')
  expect(existsSync(marker)).toBe(false)
})
