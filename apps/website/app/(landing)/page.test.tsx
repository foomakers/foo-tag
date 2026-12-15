import { describe, expect, it } from 'vitest'
import { metadata } from './page'

describe('landing metadata', () => {
  it('sets title, description and OG image', () => {
    expect(JSON.stringify(metadata.title)).toMatch(/LearnnTag/)
    expect(String(metadata.description).length).toBeGreaterThan(40)
    expect(JSON.stringify(metadata.openGraph)).toContain('/social-preview.png')
    expect(JSON.stringify(metadata.twitter)).toContain('/social-preview.png')
  })
})
