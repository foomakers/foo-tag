import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { axe } from 'vitest-axe'
import { describe, it, expect, vi } from 'vitest'
import { Button } from './Button'
import { Card } from './Card'
import { Callout } from './Callout'
import { ThemeToggle } from './ThemeToggle'
import { LanguageSelect } from './LanguageSelect'
import { NavLink } from './NavLink'
import { Badge } from './Badge'
import { Checkbox } from './Checkbox'
import { FormControls } from './FormControls.story'
import { Meter } from './Meter'
import { Select } from './Select'
import { TextArea } from './TextArea'
import { Stat } from './Stat'
import { Table } from './Table'
import { TextField } from './TextField'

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

  it('submits a form only when asked to', () => {
    render(
      <>
        <Button>add</Button>
        <Button type='submit'>save</Button>
      </>,
    )
    const types = screen.getAllByRole('button').map(b => b.getAttribute('type'))
    expect(types).toEqual(['button', 'submit'])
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

describe('ThemeToggle inline', () => {
  it('sits in the flow and shows its label, translated by the caller', () => {
    theme.value = theme.resolved = 'light'
    render(<ThemeToggle inline labels={{ light: 'Tema chiaro', dark: 'Tema scuro' }} />)
    const button = screen.getByRole('button', { name: 'Tema scuro' })
    expect(button.textContent).toBe('Tema scuro')
    expect(button.className).not.toContain('fixed')
  })
})

describe('NavLink', () => {
  it('marks only the current page', () => {
    render(
      <nav>
        <NavLink href='/' current>
          Dashboard
        </NavLink>
        <NavLink href='/canali'>Canali</NavLink>
      </nav>,
    )
    const current = screen.getByRole('link', { name: 'Dashboard' })
    expect(current.getAttribute('aria-current')).toBe('page')
    expect(current.className).toContain('bg-tag-primary')
    const other = screen.getByRole('link', { name: 'Canali' })
    expect(other.getAttribute('href')).toBe('/canali')
    expect(other.hasAttribute('aria-current')).toBe(false)
    expect(other.className).not.toContain('bg-tag-primary')
  })
})

describe('Table', () => {
  const table = (
    <Table
      label='Users'
      head={['User', 'Role']}
      rows={[
        ['Ada', <Badge key='b'>Admin</Badge>],
        ['Bob', 'Member'],
      ]}
    />
  )

  it('names the table, its columns and its rows', () => {
    render(table)
    const el = screen.getByRole('table', { name: 'Users' })
    expect(
      within(el)
        .getAllByRole('columnheader')
        .map(h => h.textContent),
    ).toEqual(['User', 'Role'])
    expect(
      within(el)
        .getAllByRole('rowheader')
        .map(h => h.textContent),
    ).toEqual(['Ada', 'Bob'])
    expect(
      within(el)
        .getAllByRole('cell')
        .map(c => c.textContent),
    ).toEqual(['Admin', 'Member'])
  })

  it('scrolls inside a region the keyboard can reach', () => {
    render(table)
    expect(screen.getByRole('region', { name: 'Users' }).tabIndex).toBe(0)
  })

  it('has no axe violations', async () => {
    const { container } = render(table)
    expect((await axe(container)).violations).toEqual([])
  })
})

describe('Badge', () => {
  it.each([
    [undefined, 'border-tag-border'],
    ['primary', 'bg-tag-primary'],
    ['secondary', 'text-tag-secondary'],
  ] as const)('%s variant', (variant, cls) => {
    render(<Badge variant={variant}>Admin</Badge>)
    expect(screen.getByText('Admin').className).toContain(cls)
  })
})

describe('Select', () => {
  const options = [
    { value: 'a', label: 'Alpha' },
    { value: 'b', label: 'Beta' },
  ]

  it('is a labelled native select reporting the chosen value', () => {
    const onChange = vi.fn()
    render(<Select label='Role' options={options} value='a' onChange={onChange} />)
    const select = screen.getByRole('combobox', { name: 'Role' }) as HTMLSelectElement
    expect(select.value).toBe('a')
    fireEvent.change(select, { target: { value: 'b' } })
    expect(onChange).toHaveBeenCalledWith('b')
  })

  it('has no axe violations', async () => {
    const { container } = render(
      <Select label='Role' options={options} value='a' onChange={() => {}} />,
    )
    expect((await axe(container)).violations).toEqual([])
  })

  it('can be disabled', () => {
    render(<Select label='Role' options={options} value='a' onChange={() => {}} disabled />)
    expect((screen.getByRole('combobox', { name: 'Role' }) as HTMLSelectElement).disabled).toBe(
      true,
    )
  })
})

describe('TextArea', () => {
  it('has its label as accessible name and reports what is typed', () => {
    const onChange = vi.fn()
    render(<TextArea label='Repositories' value='a' onChange={onChange} />)
    const field = screen.getByRole('textbox', { name: 'Repositories' }) as HTMLTextAreaElement
    expect(field.value).toBe('a')
    fireEvent.change(field, { target: { value: 'b' } })
    expect(onChange).toHaveBeenCalledWith('b')
  })
})

describe('Checkbox', () => {
  it('is a labelled native checkbox reporting its next state', () => {
    const onChange = vi.fn()
    const { rerender } = render(<Checkbox label='Linear' checked={false} onChange={onChange} />)
    const box = screen.getByRole('checkbox', { name: 'Linear' }) as HTMLInputElement
    expect(box.checked).toBe(false)
    fireEvent.click(screen.getByText('Linear'))
    expect(onChange).toHaveBeenCalledWith(true)
    rerender(<Checkbox label='Linear' checked onChange={onChange} />)
    expect(box.checked).toBe(true)
    fireEvent.click(box)
    expect(onChange).toHaveBeenLastCalledWith(false)
  })

  it('reports nothing when disabled, and has no axe violations', async () => {
    const onChange = vi.fn()
    const { container } = render(<Checkbox label='Linear' checked onChange={onChange} disabled />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Linear' }))
    expect(onChange).not.toHaveBeenCalled()
    expect((await axe(container)).violations).toEqual([])
  })
})

describe('TextField', () => {
  it.each([false, true])('is a labelled text box reporting its text (multiline: %s)', multiline => {
    const onChange = vi.fn()
    render(<TextField label='Name' value='a' onChange={onChange} multiline={multiline} />)
    const box = screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' })
    expect(box.tagName).toBe(multiline ? 'TEXTAREA' : 'INPUT')
    expect(box.value).toBe('a')
    fireEvent.change(box, { target: { value: 'b' } })
    expect(onChange).toHaveBeenCalledWith('b')
  })

  it.each([false, true])(
    'can be disabled or invalid, axe clean (multiline: %s)',
    async multiline => {
      const props = { value: '', onChange: () => {}, multiline }
      const { container } = render(
        <>
          <TextField label='Locked' {...props} disabled />
          <TextField label='Refused' {...props} invalid />
        </>,
      )
      const box = (name: string) => screen.getByRole<HTMLInputElement>('textbox', { name })
      expect(box('Locked').disabled).toBe(true)
      expect(box('Refused').getAttribute('aria-invalid')).toBe('true')
      expect((await axe(container)).violations).toEqual([])
    },
  )
})

describe('form control states', () => {
  it.each([
    ['combobox', 'Locked model', 'Refused model', 'Model'],
    ['checkbox', 'Locked', 'Refused', 'Linear'],
    ['textbox', 'Locked list', 'Refused list', 'List'],
  ])('%s can be disabled or marked invalid', (role, locked, refused, plain) => {
    render(<FormControls />)
    const named = (name: string) => screen.getByRole(role, { name }) as HTMLInputElement
    expect(named(locked).disabled).toBe(true)
    expect(named(refused).getAttribute('aria-invalid')).toBe('true')
    expect(named(refused).className).not.toBe(named(plain).className)
    expect(named(plain).disabled).toBe(false)
    expect(named(plain).getAttribute('aria-invalid')).not.toBe('true')
  })

  it('have no axe violations', async () => {
    const { container } = render(<FormControls />)
    expect((await axe(container)).violations).toEqual([])
  })
})

const langOptions = [
  { code: 'en', label: 'English', flag: 'en' },
  { code: 'it', label: 'Italiano', flag: 'it' },
] as const

function setup(value = 'en') {
  const onChange = vi.fn()
  const view = render(
    <LanguageSelect options={langOptions} value={value} onChange={onChange} label='Language' />,
  )
  const details = view.container.querySelector('details') as HTMLDetailsElement
  const summary = view.container.querySelector('summary') as HTMLElement
  return { ...view, onChange, details, summary }
}

describe('LanguageSelect', () => {
  it('names the trigger after the selected language', () => {
    expect(setup('it').summary.getAttribute('aria-label')).toBe('Language: Italiano')
  })

  it('renders nothing for an unknown value', () => {
    expect(setup('xx').container.querySelector('details')).toBeNull()
  })

  it('reports another language and closes', () => {
    const { details, getByText, onChange } = setup()
    details.open = true
    fireEvent.click(getByText('Italiano'))
    expect(onChange).toHaveBeenCalledWith('it')
    expect(details.open).toBe(false)
  })

  it('does not report the current language', () => {
    const { details, getByText, onChange } = setup()
    details.open = true
    fireEvent.click(getByText('English'))
    expect(onChange).not.toHaveBeenCalled()
    expect(details.open).toBe(false)
  })

  it('closes on Escape and on a click outside', () => {
    const { details } = setup()
    details.open = true
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(details.open).toBe(false)
    details.open = true
    fireEvent.pointerDown(document.body)
    expect(details.open).toBe(false)
  })
})

describe('LanguageSelect markup', () => {
  it('shows flag and native name for each option, active one current, no axe violations', async () => {
    const { container, details, getByText } = setup()
    details.open = true
    expect(container.querySelectorAll('[data-language-flag]').length).toBe(2)
    expect(getByText('English').closest('button')?.getAttribute('aria-current')).toBe('true')
    expect(getByText('Italiano').closest('button')?.getAttribute('aria-current')).toBeNull()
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

describe('Stat', () => {
  it('names a value and explains it', () => {
    render(<Stat label='Costo del mese' value='184,00 USD' detail='Dicembre 2026' />)
    expect(screen.getByRole('term').textContent).toBe('Costo del mese')
    const [value, detail] = screen.getAllByRole('definition').map(d => d.textContent)
    expect([value, detail]).toEqual(['184,00 USD', 'Dicembre 2026'])
  })
})

describe('Meter', () => {
  const meter = () => screen.getByRole('meter', { name: 'Anthropic' })
  const attributes = () =>
    ['aria-valuenow', 'aria-valuemin', 'aria-valuemax', 'aria-valuetext'].map(a =>
      meter().getAttribute(a),
    )

  it('exposes label, value and maximum, and shows them as text', () => {
    render(<Meter label='Anthropic' value={123} max={150} valueText='123 / 150 USD' />)
    expect(attributes()).toEqual(['123', '0', '150', '123 / 150 USD'])
    expect(screen.getByText('Anthropic')).toBeDefined()
    expect(screen.getByText('123 / 150 USD')).toBeDefined()
    expect((meter().firstElementChild as HTMLElement).style.width).toBe('82%')
  })

  it.each([
    { value: 200, max: 150, now: '150', width: '100%' },
    { value: 0, max: 0, now: '0', width: '100%' },
  ])('stays within its track for $value of $max', ({ value, max, now, width }) => {
    render(<Meter label='Anthropic' value={value} max={max} valueText='x' />)
    expect(meter().getAttribute('aria-valuenow')).toBe(now)
    expect((meter().firstElementChild as HTMLElement).style.width).toBe(width)
  })
})
