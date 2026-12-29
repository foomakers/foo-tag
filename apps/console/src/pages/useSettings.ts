import { useEffect, useState } from 'react'

export interface PageProps {
  path: string
  fetch: typeof fetch
  navigate: (url: string) => void
}

/** Why the server refused a save; empty when it did not answer. */
export interface Refusal {
  error?: string
  field?: string
  /** Slack permissions the bot token lacks. */
  scopes?: string[]
}

export type SaveResult =
  | { ok: true; defaultModel?: string; scopesVerified?: boolean }
  | { ok: false; refusal: Refusal }

export type Settings<T> = 'loading' | 'forbidden' | 'unavailable' | T

const post = (change: object): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(change),
})

/** One settings resource: its list, read again after every change or on demand, and the changes. */
export function useSettings<T extends object>(url: string, { path, fetch, navigate }: PageProps) {
  const [state, setState] = useState<Settings<T>>('loading')
  const [sending, setSending] = useState(false)

  const request = async (init?: RequestInit, to = url) => {
    const res = await fetch(to, init)
    if (res.status === 401) navigate(`/sign-in?return=${encodeURIComponent(path)}`)
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }

  const load = async (): Promise<T | undefined> => {
    try {
      const { status, body } = await request()
      if (status === 200) return (setState(body as T), body as T)
      if (status !== 401) setState(status === 403 ? 'forbidden' : 'unavailable')
    } catch {
      setState('unavailable')
    }
    return undefined
  }

  useEffect(() => void load(), [])

  const send = async (init: RequestInit, to?: string): Promise<SaveResult> => {
    setSending(true)
    try {
      const { status, body } = await request(init, to)
      if (status !== 200) return { ok: false, refusal: body }
      await load()
      return { ok: true, ...body }
    } catch {
      return { ok: false, refusal: {} }
    } finally {
      setSending(false)
    }
  }

  /** `to` is another route whose change shows in this resource. */
  const save = (change: object, to?: string) => send(post(change), to)
  const remove = () => send({ method: 'DELETE' })
  const reload = async () => {
    setSending(true)
    const settings = await load()
    setSending(false)
    return settings
  }

  return { state, sending, save, remove, reload }
}
