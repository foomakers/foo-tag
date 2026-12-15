import { DocsLayout } from 'fumadocs-ui/layouts/docs'
import { notFound } from 'next/navigation'
import type { ReactNode } from 'react'
import { docsLayoutOptions } from '@/lib/docs-layout'
import { LanguageSelector } from '@/lib/language-selector'
import { localizedSource } from '@/lib/localized-source'
import { isLocalizedLanguage, localizedPath } from '@/lib/locales'

export default async function Layout({
  children,
  params,
}: {
  children: ReactNode
  params: Promise<{ lang: string }>
}) {
  const { lang } = await params
  if (!isLocalizedLanguage(lang)) notFound()

  return (
    <DocsLayout
      {...docsLayoutOptions}
      nav={{ ...docsLayoutOptions.nav, url: localizedPath(lang, '/') }}
      containerProps={{ lang }}
      tree={localizedSource.getPageTree(lang)}
      sidebar={{ banner: <LanguageSelector /> }}>
      {children}
    </DocsLayout>
  )
}
