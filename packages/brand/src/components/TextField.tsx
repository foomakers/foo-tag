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
  required?: boolean
  disabled?: boolean
}

export function TextField(props: TextFieldProps) {
  const { label, value, onChange, type = 'text', inputMode, hint, error, ...state } = props
  const id = useId()
  const { aria, focus, notes } = useFieldNotes({ error, hint })
  return (
    <div className='tag-field flex flex-col gap-1'>
      <label htmlFor={id} className='text-sm font-medium text-tag-text'>
        {label}
      </label>
      <input
        id={id}
        type={type}
        inputMode={inputMode}
        autoComplete='off'
        spellCheck={false}
        value={value}
        onChange={e => onChange(e.target.value)}
        {...state}
        {...aria}
        className={`w-full rounded-lg border bg-tag-bg px-3 py-2 text-sm text-tag-text ${error ? 'border-tag-primary' : 'border-tag-muted'} ${focus}`}
      />
      {notes}
    </div>
  )
}
