'use client'

import { useEffect, useRef } from 'react'
import { flags } from './languageFlags'

export interface LanguageOption<Code extends string = string> {
  code: Code
  label: string
  flag?: keyof typeof flags
}

export interface LanguageSelectProps<Code extends string> {
  options: readonly LanguageOption<Code>[]
  value: Code
  onChange: (code: Code) => void
  label: string
  align?: 'left' | 'right'
  className?: string
}

function LanguageLabel({ option }: { option: LanguageOption }) {
  return (
    <>
      {option.flag && (
        <svg
          aria-hidden='true'
          data-language-flag
          width='18'
          height='12'
          viewBox='0 0 30 20'
          className='shrink-0 rounded-sm ring-1 ring-tag-border'>
          {flags[option.flag].map((shape, i) => (
            <path key={i} {...shape} />
          ))}
        </svg>
      )}
      <span lang={option.code} className='truncate'>
        {option.label}
      </span>
    </>
  )
}

function useLanguageDisclosure() {
  const disclosure = useRef<HTMLDetailsElement>(null)
  const trigger = useRef<HTMLElement>(null)

  function closeAndFocus() {
    if (!disclosure.current?.open) return
    disclosure.current.open = false
    trigger.current?.focus()
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeAndFocus()
    }
    const closeOutside = (event: Event) => {
      const element = disclosure.current
      if (element?.open && !event.composedPath().includes(element)) element.open = false
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('focusin', closeOutside)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('focusin', closeOutside)
    }
  }, [])

  return { disclosure, trigger, closeAndFocus }
}

function LanguageOptions<Code extends string>({
  options,
  value,
  align,
  onSelect,
}: Pick<LanguageSelectProps<Code>, 'options' | 'value' | 'align'> & {
  onSelect: (code: Code) => void
}) {
  return (
    <div
      className={`absolute top-full z-50 mt-1 grid w-36 rounded-lg border border-tag-border bg-tag-bg p-1 shadow-lg ${align === 'right' ? 'right-0' : 'left-0'}`}>
      {options.map(option => (
        <button
          key={option.code}
          type='button'
          aria-current={option.code === value ? 'true' : undefined}
          className='flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-left transition-colors hover:bg-tag-border focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-tag-primary aria-[current=true]:font-semibold'
          onClick={() => onSelect(option.code)}>
          <LanguageLabel option={option} />
          {option.code === value && (
            <span
              aria-hidden='true'
              className='ml-auto mr-0.5 h-2.5 w-1.5 shrink-0 rotate-45 border-b-2 border-r-2 border-current'
            />
          )}
        </button>
      ))}
    </div>
  )
}

export function LanguageSelect<Code extends string>({
  options,
  value,
  onChange,
  label,
  align = 'right',
  className,
}: LanguageSelectProps<Code>) {
  const { disclosure, trigger, closeAndFocus } = useLanguageDisclosure()
  const selected = options.find(option => option.code === value)

  if (!selected) return null

  return (
    <details ref={disclosure} className={`group relative text-sm text-tag-text ${className ?? ''}`}>
      <summary
        ref={trigger}
        role='button'
        aria-label={`${label}: ${selected.label}`}
        title={`${label}: ${selected.label}`}
        className='grid size-10 cursor-pointer list-none place-items-center rounded-full transition-colors bg-tag-border/50 hover:bg-tag-border focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tag-primary group-open:bg-tag-border [&::-webkit-details-marker]:hidden'>
        <svg
          aria-hidden='true'
          viewBox='0 0 24 24'
          className='size-[18px]'
          fill='none'
          stroke='currentColor'
          strokeWidth='1.5'>
          <circle cx='12' cy='12' r='9' />
          <ellipse cx='12' cy='12' rx='4' ry='9' />
          <path d='M3 12h18' />
        </svg>
      </summary>
      <LanguageOptions
        options={options}
        value={value}
        align={align}
        onSelect={code => {
          closeAndFocus()
          if (code !== value) onChange(code)
        }}
      />
    </details>
  )
}
