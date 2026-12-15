'use client'

import { LanguageSelect, type LanguageOption } from '@learnn/brand'
import { usePathname, useRouter } from 'next/navigation'
import {
  interfaceCopy,
  languageForPath,
  languageNames,
  languages,
  localizedPath,
  type Language,
} from './locales'

const flags = { en: '🇬🇧', it: '🇮🇹', es: '🇪🇸', de: '🇩🇪', fr: '🇫🇷' }

const options: readonly LanguageOption<Language>[] = languages.map(code => ({
  code,
  flag: flags[code],
  label: languageNames[code],
}))

export function LanguageSelector() {
  const router = useRouter()
  const path = usePathname() ?? '/'
  const language = languageForPath(path)
  const base = language === 'en' ? path : path.slice(language.length + 1) || '/'

  return (
    <LanguageSelect
      options={options}
      value={language}
      label={language === 'en' ? 'Language' : interfaceCopy[language].chooseLanguage}
      onChange={code =>
        router.push(localizedPath(code, base) + window.location.search + window.location.hash)
      }
    />
  )
}
