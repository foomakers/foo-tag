// Witness for the gitleaks secret-scan gate (gate-ci). Runs the real scanner the CI
// secret-scan job runs, against the local tree, with the project .gitleaks.toml allowlist.
// Exits 1 when gitleaks reports leaks (RED at base), 0 when the scan is clean (GREEN).
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

function repoRoot() {
  let dir = process.cwd()
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir
    const parent = dirname(dir)
    if (parent === dir) throw new Error('workspace root (pnpm-workspace.yaml) not found')
    dir = parent
  }
}

const root = repoRoot()

try {
  execFileSync(
    'gitleaks',
    [
      'detect',
      '--source',
      root,
      '--config',
      join(root, '.gitleaks.toml'),
      '--no-banner',
      '--redact',
      '--exit-code',
      '1',
    ],
    { stdio: 'inherit' },
  )
  console.log('PASS: gitleaks reported no leaks')
  process.exit(0)
} catch (err) {
  if (err && err.code === 'ENOENT') throw err
  console.error('FAIL: gitleaks reported leaks (secret-scan gate not satisfied)')
  process.exit(1)
}
