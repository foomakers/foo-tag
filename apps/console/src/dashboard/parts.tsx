import { Callout, Card } from '@learnn/brand'
import type { ReactNode } from 'react'

/** `named` is false when the content is already a region with the same name. */
export function Section(props: { title: string; named?: boolean; children: ReactNode }) {
  const { title, named = true, children } = props
  return (
    <section aria-label={named ? title : undefined}>
      <Card className='flex h-full flex-col gap-4'>
        <h2 className='text-lg font-semibold'>{title}</h2>
        {children}
      </Card>
    </section>
  )
}

export function Blank({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className='py-8 text-center text-sm'>
      <p className='font-semibold'>{title}</p>
      {children && <p className='mt-2 text-tag-muted'>{children}</p>}
    </div>
  )
}

export const unavailable = <Callout type='warning'>Non disponibile. Riprova tra poco.</Callout>

/** Title and detail on two lines, apart for screen readers too. */
export function TwoLines({ title, detail }: { title: string; detail: string }) {
  return (
    <>
      <span className='block font-semibold'>{title}</span>{' '}
      <span className='block text-tag-muted'>{detail}</span>
    </>
  )
}

export function Items({ children }: { children: ReactNode[] }) {
  return (
    <ul className='divide-y divide-tag-border text-sm'>
      {children.map((child, i) => (
        <li key={i} className='py-3'>
          {child}
        </li>
      ))}
    </ul>
  )
}
