import { readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it, expect } from 'vitest'

// Walk up from cwd to the workspace root (the dir holding pnpm-workspace.yaml),
// so the contract reads the real repo files regardless of where the runner starts.
function repoRoot(): string {
  let dir = process.cwd()
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir
    const parent = dirname(dir)
    if (parent === dir) throw new Error('workspace root (pnpm-workspace.yaml) not found')
    dir = parent
  }
}

const root = repoRoot()
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8')

const workflow = read('.github/workflows/ci.yml')
const rootPkg = JSON.parse(read('package.json')) as {
  scripts?: Record<string, string>
  devDependencies?: Record<string, string>
}

describe('CI workflow contract', () => {
  it('AC-1: runs on pull requests', () => {
    expect(workflow).toMatch(/^\s*pull_request:/m)
  })

  it('AC-2: runs on pushes to main', () => {
    expect(workflow).toMatch(/push:\s*\n\s*branches:\s*\[main\]/)
  })

  it('AC-1/AC-2: installs dependencies and runs the quality gate', () => {
    expect(workflow).toContain('pnpm install --frozen-lockfile')
    expect(workflow).toContain('pnpm quality-gate')
  })

  it('AC-3/AC-5: the quality gate is fail-closed (no continue-on-error)', () => {
    expect(workflow).not.toContain('continue-on-error')
  })

  it('AC-4: a gitleaks secret scan runs fail-closed', () => {
    expect(workflow).toContain('gitleaks detect')
    expect(workflow).toContain('--exit-code 1')
  })

  it('boundary: rapid PR updates cancel superseded runs', () => {
    expect(workflow).toMatch(/concurrency:/)
    expect(workflow).toContain('cancel-in-progress')
  })
})

describe('secret-scanning allowlist', () => {
  it('AC-4: a root .gitleaks.toml allowlist exists', () => {
    const toml = read('.gitleaks.toml')
    expect(toml).toContain('[allowlist]')
  })
})

describe('husky hooks', () => {
  const hook = (name: string): string => {
    const p = join(root, '.husky', name)
    expect(existsSync(p), `.husky/${name} must exist`).toBe(true)
    return readFileSync(p, 'utf8')
  }

  it('pre-commit runs fast local checks', () => {
    expect(hook('pre-commit')).toContain('pnpm lint')
  })

  it('pre-push runs lint', () => {
    expect(hook('pre-push')).toContain('pnpm lint')
  })

  it('hooks are executable', () => {
    for (const name of ['pre-commit', 'pre-push']) {
      const mode = statSync(join(root, '.husky', name)).mode
      expect(mode & 0o111, `.husky/${name} must be executable`).not.toBe(0)
    }
  })

  it('husky install is wired into the root prepare script', () => {
    expect(rootPkg.scripts?.['prepare']).toContain('husky')
    expect(rootPkg.devDependencies).toHaveProperty('husky')
  })
})
