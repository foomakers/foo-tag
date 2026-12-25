import { Callout } from '@learnn/brand'
import type { ReactNode } from 'react'
import type { Settings } from './useSettings'

export function Alert({ children }: { children: string }) {
  return (
    <div role='alert' className='mt-6'>
      <Callout type='warning'>{children}</Callout>
    </div>
  )
}

interface SettingsPageProps<T> {
  title: string
  subtitle: string
  state: Settings<T>
  notice?: string | undefined
  /** Said beside the title. */
  badge?: (settings: T) => ReactNode
  action?: (settings: T) => ReactNode
  children: (settings: T) => ReactNode
}

type HeadingProps<T> = Pick<SettingsPageProps<T>, 'title' | 'subtitle' | 'badge' | 'action'> & {
  settings: T | undefined
}

function Heading<T>({ title, subtitle, badge, action, settings }: HeadingProps<T>) {
  return (
    <div className='flex items-start justify-between gap-4'>
      <div>
        <div className='flex flex-wrap items-center gap-3'>
          <h1 className='text-2xl font-bold'>{title}</h1>
          {settings && badge?.(settings)}
        </div>
        <p className='mt-1 text-tag-muted'>{subtitle}</p>
      </div>
      {settings && action?.(settings)}
    </div>
  )
}

/** Heading, access and outcome messages shared by the settings pages. */
export function SettingsPage<T extends object>(props: SettingsPageProps<T>) {
  const { state, notice, children } = props
  const settings = typeof state === 'object' ? state : undefined
  return (
    <>
      <Heading {...props} settings={settings} />
      {state === 'forbidden' && (
        <Alert>Solo un admin org può vedere e cambiare questa pagina.</Alert>
      )}
      {state === 'unavailable' && <Alert>Elenco non disponibile. Riprova tra poco.</Alert>}
      {settings && notice && (
        <div role='status' className='mt-6'>
          <Callout type='info'>{notice}</Callout>
        </div>
      )}
      {settings && children(settings)}
    </>
  )
}
