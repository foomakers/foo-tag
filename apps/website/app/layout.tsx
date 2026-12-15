import type { Metadata } from 'next'
import { IBM_Plex_Mono, Manrope } from 'next/font/google'
import type { ReactNode } from 'react'
import { LocaleProvider } from '@/lib/locale-provider'
import { SITE_URL } from '@/lib/site'
import './global.css'

const sans = Manrope({ subsets: ['latin'], variable: '--font-manrope', display: 'swap' })
const mono = IBM_Plex_Mono({
  subsets: ['latin'],
  weight: ['400', '500'],
  variable: '--font-plex-mono',
  display: 'swap',
})

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: 'LearnnTag', template: '%s | LearnnTag' },
  description:
    'A Slack-native agent that refines work with your team in a thread, running repository skills in an isolated sandbox.',
  manifest: '/site.webmanifest',
  icons: {
    icon: [{ url: '/favicon.svg', type: 'image/svg+xml' }, { url: '/favicon.ico' }],
    apple: '/apple-touch-icon.png',
  },
  openGraph: { images: [{ url: '/social-preview.png', width: 1200, height: 630 }] },
  twitter: { card: 'summary_large_image', images: ['/social-preview.png'] },
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang='en' className={`${sans.variable} ${mono.variable}`} suppressHydrationWarning>
      <body>
        <LocaleProvider
          theme={{ attribute: 'class', defaultTheme: 'system', enableSystem: true }}
          search={{ options: { type: 'static', api: '/search.json' } }}>
          {children}
        </LocaleProvider>
      </body>
    </html>
  )
}
