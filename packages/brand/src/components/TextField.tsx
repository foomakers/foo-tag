'use client'

import { useId } from 'react'
import { useFieldNotes } from './fieldNotes'

export interface TextFieldProps {
  /** Visible label, also the accessible name. */
  label: string
  value: string
  onChange: (value: string) => void
  /** `password` hides what is typed. */
  type?: 'text' | 'password' | 'url'
  inputMode?: 'numeric' | 'decimal'
  hint?: string
  error?: string
  /** Marks the control as refused when the reason is shown elsewhere. */
  invalid?: boolean
  /** A text area. */
  multiline?: boolean
  required?: boolean
  disabled?: boolean
}

export function TextField(props: TextFieldProps) {
  const { label, value, onChange, type = 'text', inputMode, hint, error, ...rest } = props
  const { invalid, multiline, ...state } = rest
  const id = useId()
  const { aria, focus, notes } = useFieldNotes({ error, hint })
  const marked = Boolean(error || invalid)
  const Control = multiline ? 'textarea' : 'input'
  return (
    <div className='tag-field flex flex-col gap-1'>
      <label htmlFor={id} className='text-sm font-medium text-tag-text'>
        {label}
      </label>
      <Control
        id={id}
        {...(multiline ? { rows: 4 } : { type, inputMode })}
        autoComplete='off'
        spellCheck={false}
        value={value}
        onChange={e => onChange(e.target.value)}
        {...state}
        {...aria}
        aria-invalid={marked || undefined}
        className={`w-full rounded-lg border bg-tag-bg px-3 py-2 text-sm text-tag-text ${marked ? 'border-tag-primary' : 'border-tag-muted'} ${focus}`}
      />
      {notes}
    </div>
  )
}
