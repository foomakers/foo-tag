import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { beforeAll, describe, expect, it } from 'vitest'
import { axe } from 'vitest-axe'
import { Checkbox, Dialog, Switch, TextField } from './index'

/** jsdom has no modal dialogs: only opening and closing are stood in for. */
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true
  }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false
  }
})

const clean = async (container: Element) =>
  expect((await axe(container)).violations.map(v => v.id)).toEqual([])

describe('TextField', () => {
  function Field(props: { error?: string; hint?: string; type?: 'password' }) {
    const [value, setValue] = useState('')
    return <TextField label='Chiave API' value={value} onChange={setValue} {...props} />
  }

  it('is named by its label and reports what is typed', async () => {
    const { container } = render(<Field hint='Non è rileggibile' />)
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Chiave API' })
    fireEvent.change(input, { target: { value: 'abc' } })
    expect(input.value).toBe('abc')
    expect(input.getAttribute('aria-invalid')).toBeNull()
    const described = input.getAttribute('aria-describedby') ?? ''
    expect(document.getElementById(described)?.textContent).toBe('Non è rileggibile')
    await clean(container)
  })

  it('ties an error to the field', async () => {
    const { container } = render(<Field error='Chiave rifiutata' hint='Non è rileggibile' />)
    const input = screen.getByRole('textbox')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    const text = (input.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map(id => document.getElementById(id)?.textContent)
    expect(text).toEqual(['Chiave rifiutata', 'Non è rileggibile'])
    await clean(container)
  })

  it('hides a password and keeps it out of the browser store', () => {
    render(<Field type='password' />)
    const input = screen.getByLabelText('Chiave API')
    expect([input.getAttribute('type'), input.getAttribute('autocomplete')]).toEqual([
      'password',
      'off',
    ])
  })
})

describe.each([
  ['Checkbox', Checkbox, 'checkbox'],
  ['Switch', Switch, 'switch'],
] as const)('%s', (_, Control, role) => {
  function Toggle(props: { disabled?: boolean; error?: string }) {
    const [on, setOn] = useState(false)
    return <Control label='Attivo' checked={on} onChange={setOn} {...props} />
  }

  it('is named by its label and toggles', async () => {
    const { container } = render(<Toggle />)
    const input = screen.getByRole<HTMLInputElement>(role, { name: 'Attivo' })
    fireEvent.click(input)
    expect(input.checked).toBe(true)
    await clean(container)
  })

  it('can be disabled', () => {
    render(<Toggle disabled />)
    expect(screen.getByRole<HTMLInputElement>(role).disabled).toBe(true)
  })

  it('ties an error to the control', async () => {
    const { container } = render(<Toggle error='Serve una chiave' />)
    const input = screen.getByRole(role)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    const described = input.getAttribute('aria-describedby') ?? ''
    expect(document.getElementById(described)?.textContent).toBe('Serve una chiave')
    await clean(container)
  })
})

describe('Checkbox in a table', () => {
  it('can hide its label from view, keeping its name', () => {
    render(<Checkbox label='Abilita get' hideLabel checked onChange={() => {}} />)
    expect(screen.getByRole('checkbox', { name: 'Abilita get' })).toBeDefined()
    expect(screen.getByText('Abilita get').className).toContain('sr-only')
  })
})

describe('Dialog', () => {
  it('opens as a modal named by its title and closes on request', async () => {
    let closed = 0
    const { container } = render(
      <Dialog title='Modifica provider' closeLabel='Chiudi' onClose={() => closed++}>
        <p>Contenuto</p>
      </Dialog>,
    )
    const dialog = screen.getByRole<HTMLDialogElement>('dialog', { name: 'Modifica provider' })
    expect(dialog.open).toBe(true)
    await clean(container)
    fireEvent.click(screen.getByRole('button', { name: 'Chiudi' }))
    expect(closed).toBe(1)
    fireEvent(dialog, new Event('cancel', { cancelable: true }))
    expect(closed).toBe(2)
  })

  it('shows an error inside, announced', () => {
    render(
      <Dialog title='Server MCP' closeLabel='Chiudi' error='Chiave rifiutata' onClose={() => {}}>
        <p>Contenuto</p>
      </Dialog>,
    )
    expect(screen.getByRole('alert').textContent).toContain('Chiave rifiutata')
  })
})
