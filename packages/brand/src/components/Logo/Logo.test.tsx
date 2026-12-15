import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen } from '@testing-library/react'
import { axe } from 'vitest-axe'
import { describe, it, expect } from 'vitest'
import { Logo } from './Logo'

describe('Logo', () => {
  it('favicon shows the mark only', () => {
    const { container } = render(<Logo variant='favicon' />)
    expect(container.querySelector('[data-logo-mark]')).not.toBeNull()
    expect(container.querySelector('text')).toBeNull()
  })

  it.each(['navbar', 'full'] as const)('%s shows mark plus LearnnTag wordmark', v => {
    const { container } = render(<Logo variant={v} />)
    expect(container.querySelector('[data-logo-mark]')).not.toBeNull()
    expect(container.querySelector('text')?.textContent).toBe('LearnnTag')
  })

  it('defaults to navbar', () => {
    const { container } = render(<Logo />)
    expect(container.querySelector('text')).not.toBeNull()
  })

  it.each(['favicon', 'navbar', 'full'] as const)('%s has accessible name LearnnTag', v => {
    render(<Logo variant={v} />)
    expect(screen.getByRole('img', { name: 'LearnnTag' })).toBeDefined()
  })

  it('merges className and sizes via height prop', () => {
    const { container } = render(<Logo variant='favicon' className='mine' size={16} />)
    const svg = container.querySelector('svg')
    expect(svg?.getAttribute('class')).toContain('mine')
    expect(svg?.getAttribute('height')).toBe('16')
  })

  it('has no a11y violations', async () => {
    const { container } = render(<Logo variant='full' />)
    expect((await axe(container)).violations).toEqual([])
  })

  it('uses brand tokens only and gates hover motion', () => {
    const src = readFileSync(join(process.cwd(), 'src/components/Logo/Logo.tsx'), 'utf8')
    expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|\bdark:/)
    expect(src).toContain('--tag-primary')
    const css = readFileSync(join(process.cwd(), 'src/tokens/tokens.css'), 'utf8')
    const media = css.slice(css.indexOf('/* Logo:'))
    const [before, inside] = media.split('@media (prefers-reduced-motion: no-preference)')
    expect(before).not.toContain('.tag-logo:hover')
    expect(inside).toContain('.tag-logo:hover')
  })
})
