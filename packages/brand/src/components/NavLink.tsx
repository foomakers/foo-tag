import type { ReactNode } from 'react'

export interface NavLinkProps {
  href: string
  current?: boolean
  children: ReactNode
}

export function NavLink({ href, current = false, children }: NavLinkProps) {
  const state = current
    ? 'bg-tag-primary text-tag-primary-fg'
    : 'text-tag-muted hover:bg-tag-border hover:text-tag-text'
  return (
    <a
      href={href}
      aria-current={current ? 'page' : undefined}
      className={`block rounded-lg px-3 py-2 text-sm font-medium transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tag-primary ${state}`}>
      {children}
    </a>
  )
}
