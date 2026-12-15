import { DocsLayout } from 'fumadocs-ui/layouts/docs'
import type { ReactNode } from 'react'
import { docsLayoutOptions } from '@/lib/docs-layout'
import { LanguageSelector } from '@/lib/language-selector'
import { source } from '@/lib/source'

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <DocsLayout
      tree={source.pageTree}
      sidebar={{ banner: <LanguageSelector /> }}
      {...docsLayoutOptions}>
      {children}
    </DocsLayout>
  )
}
