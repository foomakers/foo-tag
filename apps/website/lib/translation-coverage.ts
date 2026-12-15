import { createHash } from 'node:crypto'
import { appendFileSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isLocalizedLanguage, localizedLanguages } from './locales'

function allMdx(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap(entry => {
      const file = join(directory, entry.name)
      return entry.isDirectory() ? allMdx(file) : entry.name.endsWith('.mdx') ? [file] : []
    })
    .sort()
}

function sourceRevision(contents: Buffer) {
  return createHash('sha256').update(contents).digest('hex').slice(0, 12)
}

function readTranslation(file: string, translations: string) {
  const path = relative(translations, file)
  return {
    path,
    language: path.match(/\.([^.]+)\.mdx$/)?.[1] ?? '',
    source: path.replace(/\.[^.]+\.mdx$/, '.mdx'),
    revision: readFileSync(file, 'utf8')
      .match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]
      ?.match(/^sourceRevision: ([0-9a-f]{12})\r?$/m)?.[1],
  }
}

export function translationCoverage(content: string) {
  const sources = join(content, 'docs')
  const translations = join(content, 'translations')
  const revisions = new Map(
    allMdx(sources).map(file => [relative(sources, file), sourceRevision(readFileSync(file))]),
  )
  const report = localizedLanguages.map(language => ({
    language,
    translated: new Set<string>(),
    stale: [] as string[],
    missing: [] as string[],
  }))
  const invalid: string[] = []
  for (const file of allMdx(translations)) {
    const { path, language, source, revision } = readTranslation(file, translations)
    const expected = revisions.get(source)
    if (!isLocalizedLanguage(language) || !expected || !revision) {
      invalid.push(path)
      continue
    }
    const locale = report.find(entry => entry.language === language)
    if (!locale) continue
    locale.translated.add(source)
    if (revision !== expected) {
      locale.stale.push(`${source} (expected sourceRevision: ${expected})`)
    }
  }
  for (const locale of report) {
    locale.missing.push(
      ...Array.from(revisions.keys()).filter(path => !locale.translated.has(path)),
    )
  }
  return { invalid, report, total: revisions.size }
}

function main() {
  const content = fileURLToPath(new URL('../content', import.meta.url))
  const { invalid, report, total } = translationCoverage(content)
  const summary = report.map(({ language, translated, missing, stale }) => {
    const status = `${language}: ${translated.size}/${total} translated, ${missing.length} missing, ${stale.length} stale`
    console.log(status)
    for (const file of stale) console.log(`  stale: ${file}`)
    return [
      `### ${status}`,
      ...stale.map(file => `- Stale: ${file}`),
      ...(missing.length
        ? [
            '',
            '<details><summary>Missing pages</summary>',
            '',
            ...missing.map(file => `- ${file}`),
            '',
            '</details>',
          ]
        : []),
    ].join('\n')
  })
  const githubSummary = process.env.GITHUB_STEP_SUMMARY
  if (githubSummary)
    appendFileSync(githubSummary, `\n## Documentation translations\n\n${summary.join('\n\n')}\n`)
  for (const file of invalid)
    console.error(`Invalid translation source, language or revision: ${file}`)
  if (invalid.length) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
