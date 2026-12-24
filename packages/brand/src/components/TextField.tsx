export interface TextFieldProps {
  /** Accessible name. */
  label: string
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  invalid?: boolean
  multiline?: boolean
}

export function TextField({
  label,
  value,
  onChange,
  disabled,
  invalid,
  multiline,
}: TextFieldProps) {
  const Tag = multiline ? 'textarea' : 'input'
  return (
    <Tag
      aria-label={label}
      value={value}
      disabled={disabled}
      aria-invalid={invalid}
      rows={multiline ? 4 : undefined}
      onChange={e => onChange(e.target.value)}
      className={`tag-text-field rounded-lg ${invalid ? 'border-2 border-tag-primary' : 'border border-tag-muted'} bg-tag-bg px-3 py-2 text-sm text-tag-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tag-primary disabled:cursor-not-allowed`}
    />
  )
}
