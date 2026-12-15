import type { Metadata } from 'next'
import { languages, localizedPath, type Language } from './locales'

export function localeAlternates(
  path: string,
  language: Language,
  available: readonly Language[] = languages,
) {
  return {
    canonical: localizedPath(available.includes(language) ? language : 'en', path),
    languages: Object.fromEntries([
      ['x-default', path],
      ...available.map(option => [option, localizedPath(option, path)]),
    ]),
  } satisfies Metadata['alternates']
}
