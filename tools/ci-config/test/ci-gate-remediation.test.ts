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

// Package names pnpm-workspace.yaml accounts for. pnpm 12 reads build approval from the
// `allowBuilds` map (`name: true` runs the scripts, `name: false` skips them silently);
// ERR_PNPM_IGNORED_BUILDS is raised only for a build-script package absent from it.
// The legacy pnpm 10 list keys are still read so an older layout is not silently missed.
function approvedBuildDeps(): Set<string> {
  const text = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
  const listKeys = [
    'onlyBuiltDependencies:',
    'ignoredBuiltDependencies:',
    'neverBuiltDependencies:',
  ]
  const names = new Set<string>()
  let mode: 'none' | 'list' | 'map' = 'none'
  for (const line of text.split('\n')) {
    if (line.startsWith('allowBuilds:')) {
      mode = 'map'
      continue
    }
    if (listKeys.some(k => line.startsWith(k))) {
      mode = 'list'
      continue
    }
    if (mode === 'none') continue
    const name =
      mode === 'list'
        ? /^\s+-\s+["']?([^"'\s#]+)/.exec(line)?.[1]
        : /^\s+["']?([^"'\s#:]+)["']?\s*:\s*(true|false)\b/.exec(line)?.[1]
    if (name) names.add(name)
    else mode = 'none'
  }
  return names
}

// Names explicitly allowed to run build scripts (`allowBuilds: { name: true }`).
function allowedToBuild(): Set<string> {
  const text = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
  const names = new Set<string>()
  let inMap = false
  for (const line of text.split('\n')) {
    if (line.startsWith('allowBuilds:')) {
      inMap = true
      continue
    }
    if (!inMap) continue
    const m = /^\s+["']?([^"'\s#:]+)["']?\s*:\s*(true|false)\b/.exec(line)
    if (!m) break
    if (m[2] === 'true') names.add(m[1]!)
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

  it('control: better-sqlite3 is still allowed to run its build script', () => {
    expect(allowedToBuild().has('better-sqlite3')).toBe(true)
  })
})
