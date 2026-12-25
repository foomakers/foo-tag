import { Button, TextField } from '@learnn/brand'
import type { ReactNode } from 'react'
import { keyHint, type KeyView } from './keys'

interface SettingsFormProps {
  sending: boolean
  submit: () => Promise<void>
  /** Instead of the "Salva" button. */
  actions?: ReactNode
  children: ReactNode
}

export function SettingsForm({ sending, submit, actions, children }: SettingsFormProps) {
  return (
    <form
      className='flex flex-col gap-4'
      onSubmit={e => {
        e.preventDefault()
        void submit()
      }}>
      {children}
      {actions ?? (
        <Button type='submit' disabled={sending}>
          Salva
        </Button>
      )}
    </form>
  )
}

interface KeyFieldProps {
  label: string
  /** The key in use, by hint. */
  current: KeyView
  error: string | undefined
  value: string
  onChange: (value: string) => void
}

export function KeyField({ current, ...field }: KeyFieldProps) {
  return <TextField type='password' hint={keyHint(current)} {...field} />
}
