import { docs, translations } from '@/.source'
import { loader, type MetaData, type SourceConfig, type Source } from 'fumadocs-core/source'
import { languages } from './locales'

function files(config: Source<SourceConfig>) {
  return typeof config.files === 'function' ? config.files('') : config.files
}

const english = docs.toFumadocsSource()
const englishFiles = files(english)
const englishMetadata = new Map(
  englishFiles.filter(file => file.type === 'meta').map(file => [file.path, file.data as MetaData]),
)
const localizedFiles = files(translations.toFumadocsSource()).map(file => {
  if (file.type !== 'meta') return file
  const path = file.path.replace(/\.[^.]+\.json$/, '.json')
  return { ...file, data: { ...englishMetadata.get(path), ...(file.data as MetaData) } }
})

export const localizedSource = loader({
  baseUrl: '/docs',
  source: { ...english, files: [...englishFiles, ...localizedFiles] },
  i18n: { languages: [...languages], defaultLanguage: 'en', hideLocale: 'default-locale' },
})

export function getTranslatedLanguages(slug: string[] | undefined) {
  return languages.filter(
    language =>
      language === 'en' || localizedSource.getPage(slug, language)?.file.locale === language,
  )
}
