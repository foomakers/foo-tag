'use client'

import { useId } from 'react'

const FOCUS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tag-primary focus-visible:ring-offset-2 focus-visible:ring-offset-tag-bg disabled:cursor-not-allowed disabled:opacity-60'

/** Hint and error of a form control, with the attributes that tie them to it. */
export function useFieldNotes({ error, hint }: { error?: string; hint?: string }) {
  const id = useId()
  const notes = [
    ...(error ? [{ id: `${id}-error`, text: error, style: 'font-medium text-tag-primary' }] : []),
    ...(hint ? [{ id: `${id}-hint`, text: hint, style: 'text-tag-muted' }] : []),
  ]
  return {
    focus: FOCUS,
    aria: {
      'aria-invalid': error ? true : undefined,
      'aria-describedby': notes.map(n => n.id).join(' ') || undefined,
    },
    notes: notes.map(n => (
      <span key={n.id} id={n.id} className={`text-sm ${n.style}`}>
        {n.text}
      </span>
    )),
  }
}
