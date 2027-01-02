import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REPO } from './docs-tree'

const read = (...p: string[]): string => readFileSync(join(REPO, ...p), 'utf8')
const wf = (name: string): string => read('.github', 'workflows', name)
const runs = (y: string): string[] =>
  [...y.matchAll(/^\s*(?:- )?run: (.+)$/gm)].map(m => m[1] ?? '')
const site = JSON.parse(read('apps', 'website', 'package.json')) as {
  scripts: Record<string, string>
}

describe('CI runs the website gates', () => {
  const ci = wf('ci.yml')
  const cmds = runs(ci)
  const website = ci.slice(ci.indexOf('\n  website:'))

  it('keeps browsers out of the quality gate: website test is vitest only', () => {
    expect(cmds).toContain('pnpm quality-gate')
    expect(site.scripts.test).toBe('vitest run')
    expect(ci.slice(0, ci.indexOf('\n  website:'))).not.toContain('playwright')
  })

  it('runs the private terminal regression in the Linux quality gate', () => {
    const qualityGate = ci.slice(ci.indexOf('\n  quality-gate:'), ci.indexOf('\n  website:'))
    expect(qualityGate).toContain('runs-on: ubuntu-latest')
    expect(runs(qualityGate)).toContain(
      'python3 -I apps/service/src/runner/personal-terminal.test.py',
    )
  })

  it('a separate Website job runs ct, e2e, docs-staleness and translations', () => {
    expect(website).toContain('name: Website')
    for (const c of [
      'pnpm --filter @learnn/brand ct',
      'pnpm --filter @learnn/website ct',
      'pnpm --filter @learnn/console ct',
      'pnpm --filter @learnn/website e2e',
      'pnpm --filter @learnn/website docs:staleness',
    ])
      expect(runs(website), c).toContain(c)
    expect(site.scripts.e2e).toContain('playwright.e2e.config.ts')
    expect(site.scripts['docs:staleness']).toContain('docs-staleness-check.ts')
    expect(site.scripts['docs:staleness']).toContain('docs:translations')
  })

  it('installs Chromium only, from a cached browser dir', () => {
    const installs = cmds.filter(c => c.includes('playwright install'))
    expect(installs.length).toBeGreaterThan(0)
    for (const c of installs) expect(c).toMatch(/playwright install --with-deps chromium$/)
    expect(ci).toMatch(/uses: actions\/cache@v4\s+with:\s+path: ~\/\.cache\/ms-playwright/)
  })
})

describe('website deploy workflows', () => {
  const preview = wf('website-preview-deploy.yml')
  const prod = wf('deploy-website.yml')

  it('previews PRs touching the site or the brand, gated on the repo variable and same-repo PRs', () => {
    expect(preview).toMatch(/pull_request:[\s\S]*paths:[\s\S]*'apps\/website\/\*\*'/)
    expect(preview).toContain("- 'packages/brand/**'")
    expect(preview).toContain("vars.WEBSITE_DEPLOY_ENABLED == 'true'")
    expect(preview).toContain('github.event.pull_request.head.repo.full_name == github.repository')
    expect(preview).toContain('environment_url="${{ steps.deploy.outputs.url }}"')
  })

  it('previews with --branch <pr-branch> and posts or updates the URL on the PR', () => {
    expect(preview).toContain('deploy-website.sh --branch "$PR_BRANCH"')
    expect(preview).toContain('PR_BRANCH: ${{ github.head_ref || github.ref_name }}')
    expect(preview).toContain('<!-- website-preview -->')
    expect(preview).toMatch(/gh api -X (PATCH|POST)/)
  })

  it('preview workflow refuses to run on main (production branch)', () => {
    expect(preview).toMatch(/github\.head_ref \|\| github\.ref_name\) != 'main'/)
  })

  it('deploy script rejects a preview --branch main unless --prod', () => {
    const env = {
      ...process.env,
      CLOUDFLARE_API_TOKEN: 'x',
      CLOUDFLARE_ACCOUNT_ID: 'y',
      CF_PAGES_PROJECT: 'p',
    }
    const run = (...a: string[]) =>
      spawnSync('./scripts/workflows/deploy-website.sh', [...a, '--dry-run'], {
        cwd: REPO,
        env,
        encoding: 'utf8',
      })
    const bad = run('--branch', 'main')
    expect(bad.status).not.toBe(0)
    expect(bad.stdout).not.toContain('Command: wrangler')
    expect(run('--branch', 'feature/x').status).toBe(0)
    expect(run('--prod').status).toBe(0)
  })

  it('deploys production on site changes merged to main (no release workflow) or manually', () => {
    expect(prod).toMatch(/^on:\s+workflow_dispatch:/m)
    expect(prod).toMatch(/push:\s+branches: \[main\]\s+paths:[\s\S]*'apps\/website\/\*\*'/)
    expect(prod).not.toMatch(/^\s+pull_request:/m)
    expect(prod).toContain("if: vars.WEBSITE_DEPLOY_ENABLED == 'true'")
    expect(prod).toContain('"${{ github.ref }}" != "refs/heads/main"')
    expect(prod).toContain('deploy-website.sh --prod')
  })

  it.each([
    ['preview', preview],
    ['prod', prod],
  ])('%s passes the Cloudflare secrets and project var, no Vercel', (_n, y) => {
    expect(y).toContain('CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}')
    expect(y).toContain('CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}')
    expect(y).toContain('CF_PAGES_PROJECT: ${{ vars.CF_PAGES_PROJECT }}')
    expect(y).not.toMatch(/vercel/i)
  })

  it('grants no write permission beyond deployments (and PR comments on the preview)', () => {
    const writes = (y: string) => [...y.matchAll(/^\s+([a-z-]+): write$/gm)].map(m => m[1])
    expect(writes(prod)).toEqual(['deployments'])
    expect(writes(preview)).toEqual(['deployments', 'pull-requests'])
  })
})

describe('deploy enablement doc', () => {
  it('lists the maintainer steps for Cloudflare Pages', () => {
    const readme = read('apps', 'website', 'README.md')
    for (const k of [
      'Cloudflare Pages project',
      'CLOUDFLARE_API_TOKEN',
      'CLOUDFLARE_ACCOUNT_ID',
      'CF_PAGES_PROJECT',
      'WEBSITE_DEPLOY_ENABLED',
      '--branch',
    ])
      expect(readme, k).toContain(k)
    expect(readme).not.toMatch(/vercel/i)
  })

  it('infrastructure.md describes the website on Cloudflare Pages', () => {
    expect(read('.pair', 'adoption', 'tech', 'infrastructure.md')).toMatch(/Cloudflare Pages/)
  })

  it('a decision-log entry records the website and brand decision', () => {
    const p = ['.pair', 'adoption', 'decision-log', '2026-12-15-website-and-brand-identity.md']
    expect(existsSync(join(REPO, ...p))).toBe(true)
    expect(read(...p)).toMatch(/WEBSITE_DEPLOY_ENABLED/)
  })
})
