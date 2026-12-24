import type { ReactNode } from 'react'

export interface StatProps {
  label: string
  value: ReactNode
  detail: string
}

/** One figure of a `<dl>`. */
export function Stat({ label, value, detail }: StatProps) {
  return (
    <div className='tag-stat px-6'>
      <dt className='text-sm font-semibold text-tag-muted'>{label}</dt>
      <dd className='my-1 text-2xl font-extrabold tracking-tight text-tag-text'>{value}</dd>
      <dd className='text-sm text-tag-muted'>{detail}</dd>
    </div>
  )
}
