import { describe, expect, it } from 'vitest'
import { getLLMText, llmsIndex } from './get-llm-text'

const page = {
  url: '/docs/concepts/security',
  data: {
    title: 'Security model',
    description: 'No network and no secrets in the sandbox, writes recorded before they happen.',
  },
  file: { path: 'concepts/security.mdx' },
}

describe('get-llm-text', () => {
  it('renders a page as markdown without frontmatter', async () => {
    const out = await getLLMText(page)
    expect(out.startsWith('# Security model (/docs/concepts/security)')).toBe(true)
    expect(out).toContain('Credential proxy')
    expect(out).not.toMatch(/^title:/m)
  })

  it('indexes every page with title, url and description', () => {
    expect(llmsIndex([page])).toContain(
      '- [Security model](/docs/concepts/security): No network and no secrets in the sandbox, writes recorded before they happen.',
    )
  })
})
