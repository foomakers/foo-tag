import { describe, expect, it, vi } from 'vitest'

vi.mock('next/font/google', () => {
  const font = (variable: string) => () => ({ variable, className: variable })
  return { Manrope: font('--font-manrope'), IBM_Plex_Mono: font('--font-plex-mono') }
})

const { default: RootLayout, metadata } = await import('../../app/layout')

describe('root layout', () => {
  it('sets icons, manifest, OG image and the title template', () => {
    expect(metadata.title).toEqual({ default: 'LearnnTag', template: '%s | LearnnTag' })
    expect(metadata.manifest).toBe('/site.webmanifest')
    expect(JSON.stringify(metadata.icons)).toContain('/favicon.svg')
    expect(JSON.stringify(metadata.icons)).toContain('/apple-touch-icon.png')
    expect(JSON.stringify(metadata.openGraph)).toContain('/social-preview.png')
    expect(JSON.stringify(metadata.twitter)).toContain('/social-preview.png')
  })

  it('applies brand font variables on <html> and follows the system theme', () => {
    const html = RootLayout({ children: null })
    expect(html.props.className).toBe('--font-manrope --font-plex-mono')
    const provider = html.props.children.props.children
    expect(provider.props.theme).toMatchObject({
      attribute: 'class',
      defaultTheme: 'system',
      enableSystem: true,
    })
  })
})
