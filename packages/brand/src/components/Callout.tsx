import type { ReactNode } from 'react'

export interface CalloutProps {
  type?: 'info' | 'warning' | 'tip'
  title?: string
  children: ReactNode
  className?: string
}

export function Callout({ type = 'info', title, children, className = '' }: CalloutProps) {
  const baseClass =
    'tag-callout rounded-lg p-4 border border-l-4 border-tag-border bg-tag-bg text-tag-text'

  const typeClasses = {
    info: 'border-l-tag-secondary',
    warning: 'border-l-tag-primary',
    tip: 'border-l-tag-muted',
  }

  const combinedClass = `${baseClass} ${type} ${typeClasses[type]} ${className}`.trim()

  return (
    <div className={combinedClass}>
      {title && <div className='font-semibold mb-2'>{title}</div>}
      <div>{children}</div>
    </div>
  )
}
