import { DocsLayout } from 'fumadocs-ui/layouts/docs'
import { RootProvider } from 'fumadocs-ui/provider'
import { docsLayoutOptions } from '@/lib/docs-layout'

const tree = { name: 'docs', children: [{ type: 'page' as const, name: 'Intro', url: '/docs' }] }

/** Docs chrome without the generated content source, for component tests. */
export function DocsApp() {
  return (
    <RootProvider search={{ enabled: false }}>
      <DocsLayout tree={tree} {...docsLayoutOptions}>
        <p>Hello</p>
        <div
          data-testid='swatch'
          className='border bg-fd-primary text-fd-primary-foreground border-fd-border'
        />
        <div data-testid='card' className='bg-fd-card text-fd-card-foreground' />
        <div data-testid='muted' className='bg-fd-muted text-fd-muted-foreground' />
      </DocsLayout>
    </RootProvider>
  )
}
