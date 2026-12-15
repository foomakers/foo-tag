import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { localizedLanguages, type LocalizedLanguage } from '../lib/locales'

function localizeHtml(file: string, language: LocalizedLanguage) {
  const html = readFileSync(file, 'utf8')
  // Nested App Router routes share the English root layout. Set the initial
  // document language for static HTML, before the client locale provider runs.
  writeFileSync(file, html.replace('<html lang="en"', `<html lang="${language}"`))
}

for (const language of localizedLanguages) {
  localizeHtml(join('out', `${language}.html`), language)
  const directory = join('out', language)
  if (!existsSync(directory)) continue
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.html')) {
      localizeHtml(join(entry.parentPath, entry.name), language)
    }
  }
}
