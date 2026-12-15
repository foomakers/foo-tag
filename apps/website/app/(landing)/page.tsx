import type { Metadata } from 'next'
import { localeAlternates } from '@/lib/locale-metadata'
import { META } from './constants'
import { LandingHeader } from './landing-header'
import { Cta, Hero, HowItWorks, Security, Status, What } from './sections'

export const metadata: Metadata = {
  title: { absolute: `LearnnTag | ${META.title}` },
  description: META.description,
  alternates: localeAlternates('/', 'en'),
  openGraph: {
    title: META.title,
    description: META.description,
    images: [{ url: '/social-preview.png', width: 1200, height: 630 }],
  },
  twitter: { card: 'summary_large_image', images: ['/social-preview.png'] },
}

export default function Landing() {
  return (
    <main>
      <LandingHeader />
      <Hero />
      <What />
      <HowItWorks />
      <Security />
      <Status />
      <Cta />
    </main>
  )
}
