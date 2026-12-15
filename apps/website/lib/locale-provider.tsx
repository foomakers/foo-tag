'use client'

import { I18nProvider } from 'fumadocs-ui/i18n'
import { RootProvider } from 'fumadocs-ui/provider'
import { usePathname } from 'next/navigation'
import { useEffect, type ComponentProps } from 'react'
import { interfaceCopy, languageForPath } from './locales'

export function LocaleProvider({ children, ...props }: ComponentProps<typeof RootProvider>) {
  const language = languageForPath(usePathname() ?? '/')
  useEffect(() => {
    document.documentElement.lang = language
  }, [language])

  return (
    <I18nProvider
      locale={language}
      translations={language === 'en' ? undefined : interfaceCopy[language]}>
      <RootProvider {...props}>{children}</RootProvider>
    </I18nProvider>
  )
}
