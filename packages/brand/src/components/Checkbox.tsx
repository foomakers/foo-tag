'use client'

import { useFieldNotes } from './fieldNotes'

export interface CheckboxProps {
  /** Visible label, also the accessible name. */
  label: string
  /** Keeps the label for assistive technology only, when the row already names the control. */
  hideLabel?: boolean
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  error?: string
  /** Marks the control as refused when the reason is shown elsewhere. */
  invalid?: boolean
}

export function Checkbox(props: CheckboxProps) {
  const { label, hideLabel, checked, onChange, disabled, error, invalid } = props
  const { aria, focus, notes } = useFieldNotes({ error })
  const marked = invalid && !error
  return (
    <span className='tag-checkbox flex flex-col gap-1'>
      <label className='flex items-center gap-2 text-sm text-tag-text'>
        <input
          type='checkbox'
          checked={checked}
          disabled={disabled}
          onChange={e => !disabled && onChange(e.target.checked)}
          {...aria}
          {...(marked ? { 'aria-invalid': true } : {})}
          className={`h-4 w-4 rounded accent-tag-primary ${focus}${marked ? ' outline outline-2 outline-offset-2 outline-tag-primary' : ''}`}
        />
        <span className={hideLabel ? 'sr-only' : undefined}>{label}</span>
      </label>
      {notes}
    </span>
  )
}
