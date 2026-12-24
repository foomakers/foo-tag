export interface TextAreaProps {
  /** Accessible name. */
  label: string
  value: string
  onChange: (value: string) => void
  rows?: number
  placeholder?: string
  disabled?: boolean
  invalid?: boolean
}

/** Text over several lines, such as a list with one item per line. */
export function TextArea({
  label,
  value,
  onChange,
  rows = 3,
  placeholder,
  disabled,
  invalid,
}: TextAreaProps) {
  return (
    <textarea
      aria-label={label}
      value={value}
      rows={rows}
      placeholder={placeholder}
      disabled={disabled}
      aria-invalid={invalid}
      spellCheck={false}
      onChange={e => onChange(e.target.value)}
      className={`rounded-lg ${invalid ? 'border-2 border-tag-primary' : 'border border-tag-muted'} bg-tag-bg px-3 py-2 font-mono text-sm text-tag-text placeholder:text-tag-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tag-primary disabled:cursor-not-allowed`}
    />
  )
}
