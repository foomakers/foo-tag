import { spawnSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const prefixes = /^(?:cdk\.out|foo-tag-bundle-|agent-(?:conn-|svc-|restore-|status-)?)/
const runs = process.argv.includes('--once') ? 1 : 2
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
    for (const workspace of ['@learnn/infra', '@learnn/admin-cli']) {
      const result = spawnSync('pnpm', ['--filter', workspace, 'test', '--maxWorkers=2'], {
        env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root },
        stdio: 'inherit',
      })
      if (result.status !== 0)
        throw new Error(`${workspace} failed: ${result.error ?? result.status}`)
    }
    const after = measure()
    console.log(`iteration ${iteration} after`, after)
    if (after.count !== before.count || after.bytes !== before.bytes) {
      throw new Error('Owned CDK/CLI temporary directories accumulated')
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
