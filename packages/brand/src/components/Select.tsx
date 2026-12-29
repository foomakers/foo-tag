export interface SelectProps {
  /** Accessible name. */
  label: string
  options: readonly { value: string; label: string }[]
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  invalid?: boolean
}

export function Select({ label, options, value, onChange, disabled, invalid }: SelectProps) {
  return (
    <select
      aria-label={label}
      value={value}
      disabled={disabled}
      aria-invalid={invalid}
      onChange={e => onChange(e.target.value)}
      className={`tag-select rounded-lg ${invalid ? 'border-2 border-tag-primary' : 'border border-tag-muted'} bg-tag-bg px-3 py-2 text-sm text-tag-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tag-primary disabled:cursor-not-allowed disabled:border-tag-border disabled:text-tag-muted`}>
      {options.map(o => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  )
}
