import { describe, expect, it } from 'vitest'
import { link, mention, threadLink, untrusted } from '@learnn/shared'
import { chunkHtml, renderHtml } from '../publish/render.js'

describe('renderHtml', () => {
  it('escapes HTML in plain and untrusted text', () => {
    expect(renderHtml('a < b & c > d')).toBe('a &lt; b &amp; c &gt; d')
    expect(renderHtml(untrusted('<b>x</b> & "q"'))).toBe('&lt;b&gt;x&lt;/b&gt; &amp; &quot;q&quot;')
  })

  it('renders links, mentions and thread links', () => {
    expect(renderHtml(link('docs <1>', 'https://x.io/a?b=1&c=2'))).toBe(
      '<a href="https://x.io/a?b=1&amp;c=2">docs &lt;1&gt;</a>',
    )
    expect(renderHtml(mention('42'))).toBe('<a href="tg://user?id=42">42</a>')
    expect(renderHtml(threadLink('source', '-1001234', '77'))).toBe(
      '<a href="https://t.me/c/1234/77">source</a>',
    )
  })

  it('shows only the label for a non-http link or an unaddressable chat', () => {
    expect(renderHtml(link('x', 'javascript:alert(1)'))).toBe('x')
    expect(renderHtml(threadLink('src', '555', '1'))).toBe('src')
  })
})

describe('chunkHtml', () => {
  it('returns one chunk when it fits', () => {
    expect(chunkHtml('hello', 4096)).toEqual(['hello'])
  })

  it('splits at line boundaries within the limit and loses nothing', () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n')
    const chunks = chunkHtml(text, 500)
    expect(chunks.every(c => c.length <= 500)).toBe(true)
    expect(chunks.join('\n').replace(/\n+/g, '\n')).toContain('line 49')
    expect(chunks.join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''))
  })

  it('never splits inside an entity or an anchor', () => {
    const html = `${'&amp;'.repeat(30)}<a href="https://x.io">${'l'.repeat(20)}</a>${'&lt;'.repeat(30)}`
    for (const limit of [47, 61, 100]) {
      const chunks = chunkHtml(html, limit)
      expect(chunks.join('')).toBe(html)
      for (const c of chunks) {
        expect(c.length).toBeLessThanOrEqual(Math.max(limit, 0) || 1)
        expect(c.match(/&[a-z]*(?!;)$/)).toBeNull()
        expect((c.match(/<a /g) ?? []).length).toBe((c.match(/<\/a>/g) ?? []).length)
      }
    }
  })

  it('never splits an entity, even at tiny limits', () => {
    const html = '&amp;'.repeat(30) + '&lt;'.repeat(30)
    for (const limit of [5, 7, 13]) {
      const chunks = chunkHtml(html, limit)
      expect(chunks.join('')).toBe(html)
      for (const c of chunks) expect(c).toMatch(/^(&[a-z]+;)+$/)
    }
  })

  it('degrades an anchor longer than the limit to plain text pieces', () => {
    const html = `<a href="https://x.io">${'w'.repeat(30)}</a>`
    const chunks = chunkHtml(html, 10)
    expect(chunks.every(c => c.length <= 10)).toBe(true)
    expect(chunks.join('')).toBe('w'.repeat(30))
  })
})
