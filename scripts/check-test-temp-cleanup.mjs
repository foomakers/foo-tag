import { spawnSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const prefixes =
  /^(?:cdk\.out|foo-tag-bundle-|agent-(?:conn-|svc-|restore-|status-)?|wq-|rs-|ct-|cs-|daemon-|docs-staleness-)/
const runs = process.argv.includes('--once') ? 1 : 2
const remaining = [
  [
    '@learnn/connectors',
    'work-queue.test.ts',
    'resume.test.ts',
    'channel-tracker.test.ts',
    'connector-state.test.ts',
  ],
  ['@learnn/service', 'daemon.test.ts'],
  ['@learnn/website', 'docs-staleness-check.test.ts'],
]
const suites = process.argv.includes('--remaining')
  ? remaining
  : [['@learnn/infra'], ['@learnn/admin-cli'], ...remaining]
const root = mkdtempSync(join(tmpdir(), 'foo-tag-cleanup-audit-'))
const bytes = path => {
  const stat = lstatSync(path)
  return stat.isDirectory()
    ? stat.size + readdirSync(path).reduce((sum, name) => sum + bytes(join(path, name)), 0)
    : stat.size
}
const measure = () => {
  const dirs = readdirSync(root).filter(name => prefixes.test(name))
  return { count: dirs.length, bytes: dirs.reduce((sum, name) => sum + bytes(join(root, name)), 0) }
}
try {
  for (let iteration = 1; iteration <= runs; iteration++) {
    const before = measure()
    console.log(`iteration ${iteration} before`, before)
    for (const [workspace, ...files] of suites) {
      const result = spawnSync(
        'pnpm',
        ['--filter', workspace, 'test', '--maxWorkers=2', ...files],
        {
          env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root },
          stdio: 'inherit',
        },
      )
      if (result.status !== 0)
        throw new Error(`${workspace} failed: ${result.error ?? result.status}`)
    }
    const after = measure()
    console.log(`iteration ${iteration} after`, after)
    if (after.count !== before.count || after.bytes !== before.bytes) {
      throw new Error('Owned test temporary directories accumulated')
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
