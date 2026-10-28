import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it, expect } from 'vitest'

// Walk up from cwd to the workspace root (the dir holding pnpm-workspace.yaml).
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

// Package names pnpm-workspace.yaml accounts for under any build-approval key —
// pnpm raises ERR_PNPM_IGNORED_BUILDS only for a build-script package in none of them.
function approvedBuildDeps(): Set<string> {
  const text = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
  const keys = ['onlyBuiltDependencies:', 'ignoredBuiltDependencies:', 'neverBuiltDependencies:']
  const names = new Set<string>()
  let collecting = false
  for (const line of text.split('\n')) {
    if (keys.some(k => line.startsWith(k))) {
      collecting = true
      continue
    }
    if (!collecting) continue
    const name = /^\s+-\s+["']?([^"'\s#]+)/.exec(line)?.[1]
    if (name) names.add(name)
    else collecting = false
  }
  return names
}

// package.json paths directly under one `.pnpm/<id>/node_modules` dir (scoped or not).
function* pkgJsonPaths(nmDir: string): Generator<string> {
  if (!existsSync(nmDir)) return
  for (const name of readdirSync(nmDir)) {
    if (name === '.bin') continue
    const base = join(nmDir, name)
    if (name.startsWith('@'))
      for (const sub of readdirSync(base)) yield join(base, sub, 'package.json')
    else yield join(base, 'package.json')
  }
}

function buildScriptName(pkgPath: string): string | null {
  let json: { name?: string; scripts?: Record<string, string> }
  try {
    json = JSON.parse(readFileSync(pkgPath, 'utf8'))
  } catch {
    return null
  }
  const s = json.scripts ?? {}
  const build = s['preinstall'] ?? s['install'] ?? s['postinstall']
  return build && json.name ? json.name : null
}

// Every installed package pnpm would run a build lifecycle script for — the real
// producer input behind ERR_PNPM_IGNORED_BUILDS, read from the installed tree.
function buildScriptPackages(): Set<string> {
  const pnpmDir = join(root, 'node_modules', '.pnpm')
  if (!existsSync(pnpmDir)) throw new Error('node_modules/.pnpm missing; run pnpm install first')
  const names = new Set<string>()
  for (const id of readdirSync(pnpmDir)) {
    for (const p of pkgJsonPaths(join(pnpmDir, id, 'node_modules'))) {
      const n = buildScriptName(p)
      if (n) names.add(n)
    }
  }
  return names
}

describe('CI install gate: pnpm build-script approval', () => {
  it('gate-ci: every dependency with a build script is approved in pnpm-workspace.yaml', () => {
    const approved = approvedBuildDeps()
    const unaccounted = [...buildScriptPackages()].filter(n => !approved.has(n)).sort()
    expect(unaccounted).toEqual([])
  })

  it('control: the existing better-sqlite3 approval is preserved', () => {
    expect(approvedBuildDeps().has('better-sqlite3')).toBe(true)
  })
})
