import type { Metadata } from 'next'
import { languages, localizedPath, type Language } from './locales'

const withTrailingSlash = (path: string) => (path.endsWith('/') ? path : `${path}/`)

export function localeAlternates(
  path: string,
  language: Language,
  available: readonly Language[] = languages,
) {
  return {
    canonical: withTrailingSlash(
      localizedPath(available.includes(language) ? language : 'en', path),
    ),
    languages: Object.fromEntries([
      ['x-default', withTrailingSlash(path)],
      ...available.map(option => [option, withTrailingSlash(localizedPath(option, path))]),
    ]),
  } satisfies Metadata['alternates']
}
