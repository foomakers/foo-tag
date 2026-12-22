import { CodeBlock, Pre } from 'fumadocs-ui/components/codeblock'
import defaultMdxComponents from 'fumadocs-ui/mdx'
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/page'
import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import type { HTMLAttributes, ComponentProps } from 'react'
import { localeAlternates } from '@/lib/locale-metadata'
import { getTranslatedLanguages, localizedSource } from '@/lib/localized-source'
import { isLocalizedLanguage, localizedPath } from '@/lib/locales'
import { Mermaid } from '@/lib/mermaid'

interface PageProps {
  params: Promise<{ lang: string; slug?: string[] }>
}

async function resolvePage(params: PageProps['params']) {
  const { lang, slug } = await params
  if (!isLocalizedLanguage(lang)) notFound()
  const page = localizedSource.getPage(slug, lang)
  const english = localizedSource.getPage(slug, 'en')
  if (!page || !english) notFound()
  if (page.file.locale !== lang) notFound()
  return { page, english, lang, slug }
}

export default async function Page({ params }: PageProps) {
  const { page, lang } = await resolvePage(params)
  const MDX = page.data.body
  const Link = defaultMdxComponents.a

  const link = ({ href, ...props }: ComponentProps<typeof Link>) => (
    <Link
      {...props}
      href={href && /^\/docs(?:[/#?]|$)/.test(href) ? localizedPath(lang, href) : href}
    />
  )

  const pre = (props: HTMLAttributes<HTMLPreElement>) => (
    <CodeBlock {...props} viewportProps={{ tabIndex: 0 }}>
      <Pre>{props.children}</Pre>
    </CodeBlock>
  )

  return (
    <DocsPage toc={page.data.toc}>
      <DocsTitle lang={lang}>{page.data.title}</DocsTitle>
      <DocsDescription lang={lang}>{page.data.description}</DocsDescription>
      <DocsBody lang={lang}>
        <MDX components={{ ...defaultMdxComponents, a: link, pre, Mermaid }} />
      </DocsBody>
    </DocsPage>
  )
}

export function generateStaticParams() {
  return localizedSource.generateParams().filter(({ lang }) => isLocalizedLanguage(lang))
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { page, english, lang, slug } = await resolvePage(params)
  return {
    title: page.data.title,
    description: page.data.description,
    alternates: localeAlternates(english.url, lang, getTranslatedLanguages(slug)),
  }
}
