import { CodeBlock, Pre } from 'fumadocs-ui/components/codeblock'
import defaultMdxComponents from 'fumadocs-ui/mdx'
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/page'
import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import type { HTMLAttributes } from 'react'
import { localeAlternates } from '@/lib/locale-metadata'
import { getTranslatedLanguages } from '@/lib/localized-source'
import { source } from '@/lib/source'
import { Mermaid } from '@/lib/mermaid'

// axe scrollable-region-focusable: an overflowing code viewport must be keyboard-focusable
const pre = (props: HTMLAttributes<HTMLPreElement>) => (
  <CodeBlock {...props} viewportProps={{ tabIndex: 0 }}>
    <Pre>{props.children}</Pre>
  </CodeBlock>
)

interface PageProps {
  params: Promise<{ slug?: string[] }>
}

export default async function Page(props: PageProps) {
  const { slug } = await props.params
  const page = source.getPage(slug)
  if (!page) notFound()
  const MDX = page.data.body

  return (
    <DocsPage toc={page.data.toc}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <DocsBody>
        <MDX components={{ ...defaultMdxComponents, pre, Mermaid }} />
      </DocsBody>
    </DocsPage>
  )
}

export function generateStaticParams() {
  return source.generateParams()
}

export async function generateMetadata(props: PageProps): Promise<Metadata> {
  const { slug } = await props.params
  const page = source.getPage(slug)
  if (!page) notFound()
  return {
    title: page.data.title,
    description: page.data.description,
    alternates: localeAlternates(page.url, 'en', getTranslatedLanguages(slug)),
  }
}
