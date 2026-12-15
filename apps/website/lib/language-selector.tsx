'use client'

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

export function LanguageSelector() {
  const router = useRouter()
  const path = usePathname() ?? '/'
  const language = languageForPath(path)
  const base = language === 'en' ? path : path.slice(language.length + 1) || '/'

  return (
    <select
      aria-label={language === 'en' ? 'Language' : interfaceCopy[language].chooseLanguage}
      className='h-10 cursor-pointer rounded-xl border border-tag-border bg-tag-bg px-3 text-sm font-medium text-tag-text hover:bg-tag-border'
      value={language}
      onChange={event => {
        const target = localizedPath(event.currentTarget.value as Language, base)
        router.push(target + window.location.search + window.location.hash)
      }}>
      {languages.map(option => (
        <option key={option} value={option} lang={option} aria-label={languageNames[option]}>
          {flags[option]} {languageNames[option]}
        </option>
      ))}
    </select>
  )
}
