'use client'

export interface LanguageOption<Code extends string = string> {
  code: Code
  label: string
  flag: string
}

export interface LanguageSelectProps<Code extends string> {
  options: readonly LanguageOption<Code>[]
  value: Code
  onChange: (code: Code) => void
  label: string
  className?: string
}

export function LanguageSelect<Code extends string>({
  options,
  value,
  onChange,
  label,
  className = '',
}: LanguageSelectProps<Code>) {
  return (
    <span className={`relative inline-flex ${className}`}>
      <select
        aria-label={label}
        value={value}
        onChange={event => onChange(event.currentTarget.value as Code)}
        className='h-10 cursor-pointer appearance-none rounded-xl border border-tag-border bg-tag-bg py-0 pl-3 pr-9 text-sm font-medium text-tag-text transition-colors hover:bg-tag-border focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tag-primary motion-reduce:transition-none'>
        {options.map(option => (
          <option key={option.code} value={option.code} lang={option.code}>
            {option.flag} {option.label}
          </option>
        ))}
      </select>
      <svg
        aria-hidden='true'
        data-language-chevron
        viewBox='0 0 24 24'
        fill='none'
        stroke='currentColor'
        strokeWidth='1.5'
        className='pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-tag-muted'>
        <path strokeLinecap='round' strokeLinejoin='round' d='M8 9.5l4-4 4 4M8 14.5l4 4 4-4' />
      </svg>
    </span>
  )
}
