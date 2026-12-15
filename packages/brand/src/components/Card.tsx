import type { ReactNode } from 'react'

export interface CardProps {
  children: ReactNode
  className?: string
  glass?: boolean
  variant?: 'default' | 'glow'
}

export function Card({ children, className = '', glass = false, variant = 'default' }: CardProps) {
  const baseClass =
    'tag-card rounded-2xl border border-tag-border bg-tag-bg text-tag-text p-6 shadow-sm'
  const glassClass = glass ? 'tag-glass backdrop-blur-sm' : ''
  const variantClass = variant === 'glow' ? 'tag-glow' : ''
  const combinedClass = `${baseClass} ${glassClass} ${variantClass} ${className}`.trim()

  return <div className={combinedClass}>{children}</div>
}
