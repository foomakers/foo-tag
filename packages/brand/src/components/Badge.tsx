import type { ReactNode } from 'react'

export interface BadgeProps {
  variant?: 'default' | 'primary'
  children: ReactNode
}

export function Badge({ variant = 'default', children }: BadgeProps) {
  const variantClasses = {
    default: 'border-tag-border text-tag-text',
    primary: 'border-tag-primary bg-tag-primary text-tag-primary-fg',
  }
  return (
    <span
      className={`tag-badge inline-block rounded-full border px-3 py-1 text-xs font-medium ${variantClasses[variant]}`}>
      {children}
    </span>
  )
}
