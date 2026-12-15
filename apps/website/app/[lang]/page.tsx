import { Button, Logo } from '@learnn/brand'
import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { GITHUB_URL } from '@/app/(landing)/constants'
import { LandingHeader } from '@/app/(landing)/landing-header'
import { landingCopy } from '@/lib/landing-copy'
import { localeAlternates } from '@/lib/locale-metadata'
import {
  isLocalizedLanguage,
  localizedLanguages,
  localizedPath,
  type LocalizedLanguage,
} from '@/lib/locales'

interface PageProps {
  params: Promise<{ lang: string }>
}

export function generateStaticParams() {
  return localizedLanguages.map(lang => ({ lang }))
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { lang } = await params
  if (!isLocalizedLanguage(lang)) notFound()
  const { title, description } = landingCopy[lang]
  return {
    title,
    description,
    alternates: localeAlternates('/', lang),
    openGraph: { title, description, images: ['/social-preview.png'] },
  }
}

export default async function Landing({ params }: PageProps) {
  const { lang } = await params
  if (!isLocalizedLanguage(lang)) notFound()
  const copy = landingCopy[lang]
  return (
    <main lang={lang}>
      <LandingHeader />
      <section className='mx-auto flex max-w-5xl flex-col items-center gap-6 px-6 py-16 text-center md:py-24'>
        <Logo variant='full' size={64} className='max-w-full' />
        <h1 className='text-4xl font-extrabold md:text-6xl'>{copy.title}</h1>
        <p className='max-w-2xl text-lg text-tag-muted'>{copy.description}</p>
        <div className='flex flex-wrap justify-center gap-3'>
          <Button as='a' href={localizedPath(lang, '/docs/getting-started')}>
            {copy.start}
          </Button>
          <Button as='a' variant='outline' href={localizedPath(lang, '/docs')}>
            {copy.docs}
          </Button>
        </div>
      </section>
      <section className='mx-auto grid max-w-5xl gap-x-8 gap-y-10 px-6 py-12 md:grid-cols-2'>
        {copy.sections.map(([title, body]) => (
          <section key={title}>
            <h2 className='text-2xl font-bold'>{title}</h2>
            <p className='mt-3 text-tag-muted'>{body}</p>
          </section>
        ))}
      </section>
      <LandingLinks lang={lang} />
    </main>
  )
}

function LandingLinks({ lang }: { lang: LocalizedLanguage }) {
  const copy = landingCopy[lang]
  return (
    <footer className='mx-auto flex max-w-5xl flex-wrap justify-center gap-3 px-6 py-12'>
      <Button as='a' href={localizedPath(lang, '/docs/getting-started/slack')}>
        {copy.slack}
      </Button>
      <Button as='a' variant='outline' href={localizedPath(lang, '/docs/concepts/security')}>
        {copy.security}
      </Button>
      <Button as='a' variant='outline' href={localizedPath(lang, '/docs/operations/deploy')}>
        {copy.run}
      </Button>
      <Button as='a' variant='ghost' href={GITHUB_URL}>
        GitHub
      </Button>
    </footer>
  )
}
