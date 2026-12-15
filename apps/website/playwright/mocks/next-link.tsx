import type { ComponentPropsWithoutRef } from 'react'

export default function Link({ href, ...props }: ComponentPropsWithoutRef<'a'> & { href: string }) {
  return <a href={href} {...props} />
}
