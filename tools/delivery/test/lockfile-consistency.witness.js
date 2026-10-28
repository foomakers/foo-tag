// Witness for the base-sync lockfile-consistency defect (r1-1). The merge 28379ca kept
// package.json's husky@^9.1.7 devDependency but took a pnpm-lock.yaml that drops husky's
// entries and never adds the tools/ci-config importer (its slot is still tools/delivery).
// The CI install step (.github/workflows/ci.yml) and the .husky/pre-push gate both run
// `pnpm install --frozen-lockfile`, which exits 1 (ERR_PNPM_OUTDATED_LOCKFILE) on this head.
// RED at base (lockfile disagrees with package.json); GREEN once the lockfile is regenerated.
// --offline keeps the witness hermetic: the frozen-lockfile check runs before any fetch.
// Housed in tools/delivery (installed on the base, lintable+sealable) — NOT in the new,
// defect-un-installable tools/ci-config whose missing node_modules crash the seal pre-gate.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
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

function rootImporterBlocks(lock) {
  // pnpm 12 / lockfileVersion 9.0 writes pnpm-lock.yaml as several YAML documents (one
  // manages pnpm itself via packageManagerDependencies, one is the real workspace lockfile),
  // so `importers:` and its root `.:` entry appear more than once — collect EVERY `.:` block.
  // pnpm also emits a blank line after `importers:` and nests a root dep under
  // `.: > devDependencies:` at 6-space indent (husky lives in the workspace document only).
  // Each block is bounded at the next top-level key — another importer at 2-space indent or a
  // 0-space section key (packages:/snapshots:) — so a deeper package key never leaks in.
  const re = /^importers:\n(?:\n)* {2}\.:\n/gm
  const blocks = []
  let m
  while ((m = re.exec(lock)) !== null) {
    const rest = lock.slice(m.index + m[0].length)
    const next = rest.match(/^ {0,2}\S/m)
    blocks.push(next ? rest.slice(0, next.index) : rest)
  }
  return blocks.join('\n')
}

const root = repoRoot()
const failures = []

// 1. Authoritative oracle: the frozen-lockfile install the CI step and pre-push gate run.
try {
  execFileSync('pnpm', ['install', '--frozen-lockfile', '--offline'], {
    cwd: root,
    stdio: 'inherit',
  })
} catch (err) {
  if (err && err.code === 'ENOENT') throw err
  failures.push(
    'pnpm install --frozen-lockfile exited non-zero: lockfile out of sync with package.json',
  )
}

// 2. Structural post-conditions the finding names, read from the committed lockfile.
const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8')
if (!/^ {6}husky:/m.test(rootImporterBlocks(lock))) {
  failures.push('pnpm-lock.yaml root importer does not list husky')
}
if (!/^ {2}tools\/ci-config:/m.test(lock)) {
  failures.push('pnpm-lock.yaml is missing the tools/ci-config importer entry')
}

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL: ${f}`)
  process.exit(1)
}

console.log(
  'PASS: pnpm-lock.yaml is consistent with package.json (husky + tools/ci-config present)',
)
process.exit(0)
