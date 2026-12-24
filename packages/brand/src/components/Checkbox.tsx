export interface CheckboxProps {
  /** Visible label, also the accessible name. */
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
}

export function Checkbox({ label, checked, onChange, disabled }: CheckboxProps) {
  return (
    <label className='tag-checkbox flex items-center gap-2 text-sm text-tag-text'>
      <input
        type='checkbox'
        checked={checked}
        disabled={disabled}
        onChange={e => !disabled && onChange(e.target.checked)}
        className='h-4 w-4 rounded accent-tag-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tag-primary focus-visible:ring-offset-2 focus-visible:ring-offset-tag-bg disabled:cursor-not-allowed'
      />
      {label}
    </label>
  )
}
