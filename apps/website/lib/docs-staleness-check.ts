/**
 * Docs staleness check (file-based, no git history): fails when the docs drift from the sources.
 * - every runbook docs/runbook-<name>.md has a page content/docs/operations/<name>.mdx
 * - every ADR is summarized in reference/decisions.mdx unless marked <!-- website: omit -->
 * Usage: tsx lib/docs-staleness-check.ts  (DOCS_STALENESS_ROOT overrides the repo root)
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export interface Sources {
  runbooks: string[]
  operations: string[]
  adrs: string[]
  omittedAdrs: string[]
  decisions: string
}

const hasDecision = (decisions: string, number: string) =>
  new RegExp(`\\bADR-${number}\\b`).test(decisions)

export const findDrift = (s: Sources): string[] => [
  ...s.runbooks
    .filter(r => !s.operations.includes(r))
    .map(r => `runbook docs/runbook-${r}.md has no page operations/${r}.mdx`),
  ...s.adrs
    .filter(n => !hasDecision(s.decisions, n))
    .map(n => `ADR-${n} missing from reference/decisions.mdx`),
  ...s.omittedAdrs
    .filter(n => hasDecision(s.decisions, n))
    .map(n => `ADR-${n} should be omitted from reference/decisions.mdx`),
]

const names = (dir: string, re: RegExp): string[] =>
  existsSync(dir)
    ? readdirSync(dir)
        .map(n => re.exec(n)?.[1])
        .filter((n): n is string => Boolean(n))
        .sort()
    : []

export const readSources = (root: string): Sources => {
  const docs = join(root, 'apps', 'website', 'content', 'docs')
  const adrDir = join(root, '.pair', 'adoption', 'tech', 'adr')
  const adrs: string[] = []
  const omittedAdrs: string[] = []
  for (const file of names(adrDir, /^(adr-\d{3}-.+\.md)$/)) {
    const markdown = readFileSync(join(adrDir, file), 'utf8')
    const target = /^<!-- website: omit -->\s*$/m.test(markdown) ? omittedAdrs : adrs
    target.push(file.slice(4, 7))
  }
  return {
    runbooks: names(join(root, 'docs'), /^runbook-(.+)\.md$/),
    operations: names(join(docs, 'operations'), /^(.+)\.mdx$/),
    adrs,
    omittedAdrs,
    decisions: readFileSync(join(docs, 'reference', 'decisions.mdx'), 'utf8'),
  }
}

export const main = (): number => {
  const root =
    process.env.DOCS_STALENESS_ROOT ?? fileURLToPath(new URL('../../..', import.meta.url))
  const drift = findDrift(readSources(root))
  console.log(drift.length ? `FAIL: ${drift.length} stale` : 'PASS: docs in sync with sources')
  for (const d of drift) console.log(`  - ${d}`)
  return drift.length ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main())
