import { describe, expect, it } from 'vitest'
import { localeAlternates } from './locale-metadata'

describe('localeAlternates', () => {
  it('uses trailing slashes for canonical and language URLs', () => {
    expect(localeAlternates('/docs', 'it')).toEqual({
      canonical: '/it/docs/',
      languages: {
        'x-default': '/docs/',
        en: '/docs/',
        it: '/it/docs/',
        es: '/es/docs/',
        de: '/de/docs/',
        fr: '/fr/docs/',
      },
    })
  })
})
