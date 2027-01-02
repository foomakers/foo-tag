import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { REPO } from './contracts/docs-tree'
import { findDrift, readSources, type Sources } from './docs-staleness-check'

const clean: Sources = {
  runbooks: ['deploy', 'onboarding'],
  operations: ['budgets', 'deploy', 'onboarding'],
  adrs: ['001', '002'],
  omittedAdrs: [],
  decisions: '| ADR-001 | monolith |\n| ADR-002 | infra |',
}

describe('findDrift', () => {
  it('is empty when docs match the sources', () => {
    expect(findDrift(clean)).toEqual([])
  })

  it('reports a runbook with no operations page', () => {
    expect(findDrift({ ...clean, runbooks: [...clean.runbooks, 'restore'] })).toEqual([
      'runbook docs/runbook-restore.md has no page operations/restore.mdx',
    ])
  })

  it('reports an ADR missing from the decisions summary', () => {
    expect(findDrift({ ...clean, adrs: [...clean.adrs, '003'] })).toEqual([
      'ADR-003 missing from reference/decisions.mdx',
    ])
  })

  it('does not accept an ADR number that only prefixes a listed one', () => {
    expect(findDrift({ ...clean, adrs: ['00'], decisions: 'ADR-001' })).toEqual([
      'ADR-00 missing from reference/decisions.mdx',
    ])
  })

  it('lists every drift at once', () => {
    expect(findDrift({ ...clean, runbooks: ['x'], adrs: ['009'] })).toHaveLength(2)
  })
})

const put = (root: string, rel: string, text = ''): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), text)
}

const fixture = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'docs-staleness-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const docs = 'apps/website/content/docs'
  put(root, 'docs/runbook-deploy.md')
  put(root, 'docs/docker-pi-contract.md')
  put(root, `${docs}/operations/deploy.mdx`)
  put(root, '.pair/adoption/tech/adr/adr-001-architecture-pattern.md')
  put(root, '.pair/adoption/tech/adr/README.md')
  put(root, `${docs}/reference/decisions.mdx`, '| ADR-001 | monolith |')
  return root
}

describe('readSources', () => {
  it('reads runbooks, operations pages and ADR numbers, skipping other files', () => {
    const s = readSources(fixture())
    expect(s.runbooks).toEqual(['deploy'])
    expect(s.operations).toEqual(['deploy'])
    expect(s.adrs).toEqual(['001'])
  })

  it('requires website summaries for unmarked ADRs and rejects summaries of omitted ADRs', () => {
    const root = fixture()
    put(root, '.pair/adoption/tech/adr/adr-002-unlisted.md', '# ADR-002\n\n<!-- website: omit -->')
    put(root, '.pair/adoption/tech/adr/adr-003-published.md', '# ADR-003')
    const sources = readSources(root)
    expect(findDrift(sources)).toEqual(['ADR-003 missing from reference/decisions.mdx'])
    expect(findDrift({ ...sources, decisions: '| ADR-001 | ADR-002 | ADR-003 |' })).toEqual([
      'ADR-002 should be omitted from reference/decisions.mdx',
    ])
  })

  it('finds no drift in this repository', () => {
    expect(findDrift(readSources(REPO))).toEqual([])
  })
})

describe('docs:staleness CLI', () => {
  const run = (root: string) =>
    spawnSync(
      join(__dirname, '..', 'node_modules', '.bin', 'tsx'),
      [join(__dirname, 'docs-staleness-check.ts')],
      {
        env: { ...process.env, DOCS_STALENESS_ROOT: root },
        encoding: 'utf8',
        timeout: 30_000,
      },
    )

  it('exits 0 when in sync', () => {
    const r = run(fixture())
    expect(r.stdout).toContain('PASS')
    expect(r.status).toBe(0)
  }, 30_000)

  it('exits 1 and lists the drift', () => {
    const root = fixture()
    put(root, 'docs/runbook-restore.md')
    put(root, '.pair/adoption/tech/adr/adr-002-infrastructure-strategy.md')
    const r = run(root)
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('runbook docs/runbook-restore.md has no page operations/restore.mdx')
    expect(r.stdout).toContain('ADR-002 missing from reference/decisions.mdx')
  }, 30_000)
})
