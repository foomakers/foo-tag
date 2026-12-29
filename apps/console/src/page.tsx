import { Callout } from '@learnn/brand'
import type { ReactNode } from 'react'

export interface PageProps {
  path: string
  fetch: typeof fetch
  navigate: (url: string) => void
}

export type Request = (
  url: string,
  init?: RequestInit,
) => Promise<{ status: number; body: unknown }>

/** JSON requests of a page; an ended session leads to sign-in and back. */
export const requestOf =
  ({ path, fetch, navigate }: PageProps): Request =>
  async (url, init) => {
    const res = await fetch(url, init)
    if (res.status === 401) navigate(`/sign-in?return=${encodeURIComponent(path)}`)
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }

export type Notice = {
  ok: boolean
  text: string
  /** Where a refusal is fixed. */
  link?: { href: string; label: string }
}

export function Alert({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div role='alert' className='mt-6'>
      <Callout type='warning' title={title}>
        {children}
      </Callout>
    </div>
  )
}

/** The reason, then the link that fixes it. */
export function Refusal({ text, link }: Notice) {
  return (
    <>
      {text}
      {link && (
        <>
          {' '}
          <a href={link.href} className='font-medium underline'>
            {link.label}
          </a>
        </>
      )}
    </>
  )
}

export function Outcome({ notice }: { notice: Notice | undefined }) {
  if (!notice) return null
  if (!notice.ok)
    return (
      <Alert>
        <Refusal {...notice} />
      </Alert>
    )
  return (
    <div role='status' className='mt-6'>
      <Callout type='info'>{notice.text}</Callout>
    </div>
  )
}
