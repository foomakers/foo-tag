import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REPO } from './docs-tree'

/**
 * The deploy script builds through turbo (`build` dependsOn `^build`): a direct package-script build
 * skips the workspace dependencies' builds. It then uploads the static `out/` with wrangler.
 */
const WEBSITE = join(REPO, 'apps', 'website')
const pkg = JSON.parse(readFileSync(join(WEBSITE, 'package.json'), 'utf8')) as {
  name: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}
const script = readFileSync(join(REPO, 'scripts', 'workflows', 'deploy-website.sh'), 'utf8')
const cmd = /^\s*(pnpm turbo run build[^\n]*)$/m.exec(script)?.[1]?.trim() ?? ''

describe('deploy-website.sh build + Cloudflare Pages deploy', () => {
  it('routes the build through turbo, filtered on the website package name', () => {
    expect(cmd, 'deploy script has no turbo build').toMatch(/^pnpm turbo run build\b/)
    expect(/--filter[= ](\S+)/.exec(cmd)?.[1], 'turbo filter ≠ package name').toBe(pkg.name)
    expect(script).not.toMatch(/pnpm --filter \S+ build/)
  })

  it('turbo schedules the site build after every workspace dependency build', () => {
    const args = cmd
      .replace(/^pnpm turbo run /, '')
      .split(/\s+/)
      .filter(Boolean)
    let out: string
    try {
      out = execFileSync('pnpm', ['turbo', 'run', ...args, '--dry=json'], {
        cwd: REPO,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 45_000,
      })
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; message?: string }
      throw new Error(
        `turbo rejected ${cmd}: ${[err.stdout, err.stderr].join('\n').trim() || err.message}`,
      )
    }
    const plan = JSON.parse(out) as { tasks: { taskId: string; dependencies?: string[] }[] }
    const site = plan.tasks.find(t => t.taskId === `${pkg.name}#build`)
    expect(site, `${pkg.name}#build not in the turbo graph`).toBeDefined()
    const deps = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })
      .filter(([, v]) => v.startsWith('workspace:'))
      .map(([k]) => `${k}#build`)
    expect(deps.length).toBeGreaterThan(0)
    for (const d of deps) expect(site?.dependencies ?? [], d).toContain(d)
  }, 60_000)

  it('deploys out/ with wrangler pages deploy, production branch main', () => {
    expect(script).toMatch(/wrangler(@\S+)? pages deploy out\b/)
    expect(script).toContain('--project-name "$CF_PAGES_PROJECT"')
    expect(script).toMatch(/--branch "\$BRANCH"/)
    expect(script).toMatch(/BRANCH="main"/)
  })

  it('has no Vercel left: no vercel.json, no VERCEL_* reference', () => {
    expect(existsSync(join(WEBSITE, 'vercel.json'))).toBe(false)
    expect(script).not.toMatch(/vercel/i)
  })
})

describe('deploy-website.sh fail-fast and dry-run', () => {
  const run = (args: string[], env: Record<string, string>) => {
    try {
      const stdout = execFileSync(
        'bash',
        [join(REPO, 'scripts', 'workflows', 'deploy-website.sh'), ...args],
        {
          cwd: REPO,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { PATH: process.env.PATH ?? '', ...env } as unknown as NodeJS.ProcessEnv,
        },
      )
      return { code: 0, out: stdout }
    } catch (e) {
      const err = e as { status: number; stdout: string; stderr: string }
      return { code: err.status, out: err.stdout + err.stderr }
    }
  }
  const all = {
    CLOUDFLARE_API_TOKEN: 't',
    CLOUDFLARE_ACCOUNT_ID: 'a',
    CF_PAGES_PROJECT: 'p',
  }

  it.each(Object.keys(all))(
    'exits non-zero naming %s when it is missing, before building',
    name => {
      const env = { ...all } as Record<string, string>
      delete env[name]
      const r = run(['--prod'], env)
      expect(r.code).not.toBe(0)
      expect(r.out).toContain(name)
      expect(r.out).not.toMatch(/turbo/i)
    },
  )

  it('prod dry-run targets branch main', () => {
    const r = run(['--prod', '--dry-run'], all)
    expect(r.code).toBe(0)
    expect(r.out).toContain('wrangler pages deploy out --project-name p --branch main')
  })

  it('preview dry-run needs --branch and passes it through', () => {
    expect(run(['--dry-run'], all).code).not.toBe(0)
    const r = run(['--dry-run', '--branch', 'feature/x'], all)
    expect(r.code).toBe(0)
    expect(r.out).toContain('--branch feature/x')
  })
})
