'use client'

import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { Button } from './Button'
import { Callout } from './Callout'

export interface DialogProps {
  /** Heading, also the accessible name. */
  title: string
  closeLabel: string
  /** Asked by the close button and by Escape; the caller stops rendering the dialog. */
  onClose: () => void
  error?: string
  children: ReactNode
}

/** A modal over the page while it is rendered; focus goes back where it was on closing. */
export function Dialog({ title, closeLabel, onClose, error, children }: DialogProps) {
  const id = useId()
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      onCancel={e => {
        e.preventDefault()
        onClose()
      }}
      className='tag-dialog w-full max-w-xl rounded-tag border border-tag-border bg-tag-bg p-6 text-tag-text backdrop:bg-tag-bg backdrop:opacity-80'>
      <div className='flex items-start justify-between gap-4'>
        <h2 id={id} className='text-lg font-semibold'>
          {title}
        </h2>
        <Button variant='ghost' onClick={onClose}>
          {closeLabel}
        </Button>
      </div>
      {error && (
        <div role='alert' className='mt-4'>
          <Callout type='warning'>{error}</Callout>
        </div>
      )}
      <div className='mt-4'>{children}</div>
    </dialog>
  )
}
