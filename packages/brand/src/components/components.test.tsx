import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, fireEvent } from '@testing-library/react'
import { axe } from 'vitest-axe'
import { describe, it, expect, vi } from 'vitest'
import { Button } from './Button'
import { Card } from './Card'
import { Callout } from './Callout'
import { ThemeToggle } from './ThemeToggle'
import { LanguageSelect } from './LanguageSelect'

const theme = vi.hoisted(() => ({ value: 'light', resolved: 'light', set: vi.fn() }))
vi.mock('next-themes', () => ({
  useTheme: () => ({ theme: theme.value, resolvedTheme: theme.resolved, setTheme: theme.set }),
}))

describe('Button', () => {
  it.each(['primary', 'secondary', 'ghost', 'outline'] as const)('%s uses token classes', v => {
    render(<Button variant={v}>go</Button>)
    const cls = screen.getByRole('button').className
    expect(cls).toContain('tag-')
    expect(cls).toContain(v)
  })

  it('defaults to primary and renders a button', () => {
    render(<Button>go</Button>)
    expect(screen.getByRole('button').className).toContain('bg-tag-primary')
  })

  it('renders an anchor with as="a"', () => {
    render(
      <Button as='a' href='/x'>
        go
      </Button>,
    )
    expect(screen.getByRole('link').getAttribute('href')).toBe('/x')
  })

  it('has no a11y violations', async () => {
    const { container } = render(<Button>go</Button>)
    expect((await axe(container)).violations).toEqual([])
  })
})

describe('Card', () => {
  it('uses token classes and custom className', () => {
    const { container } = render(<Card className='mine'>c</Card>)
    expect(container.firstElementChild?.className).toMatch(/tag-card.*bg-tag-bg.*mine/)
  })

  it('glass and glow variants', () => {
    const { container } = render(
      <Card glass variant='glow'>
        c
      </Card>,
    )
    expect(container.firstElementChild?.className).toContain('tag-glass')
    expect(container.firstElementChild?.className).toContain('tag-glow')
  })
})

describe('Callout', () => {
  it.each([
    ['info', 'border-l-tag-secondary'],
    ['warning', 'border-l-tag-primary'],
    ['tip', 'border-l-tag-muted'],
  ] as const)('%s type border', (type, cls) => {
    const { container } = render(<Callout type={type}>body</Callout>)
    expect(container.firstElementChild?.className).toContain(cls)
  })

  it('renders title only when given', () => {
    const { rerender } = render(<Callout>body</Callout>)
    expect(screen.queryByText('T')).toBeNull()
    rerender(<Callout title='T'>body</Callout>)
    expect(screen.getByText('T')).toBeDefined()
  })
})

describe('ThemeToggle', () => {
  it('toggles to the other theme on click', () => {
    theme.value = theme.resolved = 'light'
    render(<ThemeToggle />)
    fireEvent.click(screen.getByRole('button', { name: 'Switch to dark mode' }))
    expect(theme.set).toHaveBeenCalledWith('dark')
  })

  it('labels switch to light in dark mode', () => {
    theme.value = theme.resolved = 'dark'
    render(<ThemeToggle />)
    expect(screen.getByRole('button', { name: 'Switch to light mode' })).toBeDefined()
  })

  it('uses resolvedTheme when theme is system', () => {
    theme.value = 'system'
    theme.resolved = 'dark'
    theme.set.mockClear()
    render(<ThemeToggle />)
    fireEvent.click(screen.getByRole('button', { name: 'Switch to light mode' }))
    expect(theme.set).toHaveBeenCalledWith('light')
  })

  it('renders a neutral placeholder before hydration', async () => {
    const { renderToString } = await import('react-dom/server')
    const html = renderToString(<ThemeToggle />)
    expect(html).not.toContain('<button')
    expect(html).toContain('aria-hidden="true"')
  })

  it('honors reduced motion', () => {
    render(<ThemeToggle />)
    expect(screen.getByRole('button').className).toContain('motion-reduce:transition-none')
  })
})

describe('LanguageSelect', () => {
  const options = [
    { code: 'en', flag: '🇬🇧', label: 'English' },
    { code: 'it', flag: '🇮🇹', label: 'Italiano' },
  ]

  it('renders labelled select with flag and native name', () => {
    render(<LanguageSelect options={options} value='en' onChange={() => {}} label='Language' />)
    const select = screen.getByRole('combobox', { name: 'Language' }) as HTMLSelectElement
    expect(select.value).toBe('en')
    expect(screen.getByRole('option', { name: '🇮🇹 Italiano' })).toBeTruthy()
  })

  it('calls onChange with the code', () => {
    const onChange = vi.fn()
    render(<LanguageSelect options={options} value='en' onChange={onChange} label='Language' />)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'it' } })
    expect(onChange).toHaveBeenCalledWith('it')
  })

  it('has chevron, visible focus ring, no a11y violations', async () => {
    const { container } = render(
      <LanguageSelect options={options} value='en' onChange={() => {}} label='Language' />,
    )
    expect(container.querySelector('[data-language-chevron]')).toBeTruthy()
    expect(screen.getByRole('combobox').className).toContain('focus-visible:outline-tag-primary')
    expect((await axe(container)).violations).toEqual([])
  })
})

describe('brand tokens only', () => {
  const dir = join(process.cwd(), 'src/components')
  const sources = readdirSync(dir).filter(f => /\.tsx$/.test(f) && !/test/.test(f))

  it.each(sources)('%s has no hex, rgb or hsl colors', f => {
    const src = readFileSync(join(dir, f), 'utf8')
    expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/)
  })

  it.each(sources)('%s has no non-token palette utilities or dark: variants', f => {
    const src = readFileSync(join(dir, f), 'utf8')
    expect(src).not.toMatch(
      /\b(?:bg|text|border|ring)-(?:white|black|slate|blue|teal|amber|gray)\b|\bdark:/,
    )
  })
})
