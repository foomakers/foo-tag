import { createSearchAPI } from 'fumadocs-core/search/server'
import { languages, type Language } from '@/lib/locales'
import { localizedSource } from '@/lib/localized-source'

export const dynamic = 'force-static'

const tokenizerLanguages: Record<Language, string> = {
  en: 'english',
  it: 'italian',
  es: 'spanish',
  de: 'german',
  fr: 'french',
}

// Fumadocs 14's i18n exporter serializes Map with Object.entries, yielding an
// empty index. Export each language using the working single-language API.
export async function GET() {
  const data = await Promise.all(
    languages.map(async language => {
      const indexes = localizedSource.getPages(language).map(page => ({
        id: page.url,
        url: page.url,
        title: page.data.title,
        description: page.data.description,
        structuredData: page.data.structuredData,
      }))
      const index = await createSearchAPI('advanced', {
        indexes,
        language: tokenizerLanguages[language],
      }).export()
      return [language, index] as const
    }),
  )
  return Response.json({ type: 'i18n', data: Object.fromEntries(data) })
}
