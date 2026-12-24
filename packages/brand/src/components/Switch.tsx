'use client'

import { useFieldNotes } from './fieldNotes'

export interface SwitchProps {
  /** Visible label, also the accessible name. */
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  error?: string
}

const TRACK =
  'h-6 w-11 shrink-0 appearance-none rounded-full border border-tag-muted bg-tag-bg checked:border-tag-primary checked:bg-tag-primary motion-safe:transition-colors'
const THUMB =
  "before:mt-0.5 before:block before:h-4 before:w-4 before:translate-x-1 before:rounded-full before:bg-tag-muted before:content-[''] checked:before:translate-x-5 checked:before:bg-tag-primary-fg motion-safe:before:transition-transform"

export function Switch({ label, checked, onChange, disabled, error }: SwitchProps) {
  const { aria, focus, notes } = useFieldNotes({ error })
  return (
    <span className='tag-switch flex flex-col gap-1'>
      <label className='flex items-center gap-3 text-sm font-medium text-tag-text'>
        <input
          type='checkbox'
          role='switch'
          checked={checked}
          disabled={disabled}
          onChange={e => onChange(e.target.checked)}
          {...aria}
          className={`${TRACK} ${THUMB} ${focus}`}
        />
        {label}
      </label>
      {notes}
    </span>
  )
}
