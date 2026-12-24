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
}

export type SaveResult = { ok: true; defaultModel?: string } | { ok: false; refusal: Refusal }

export type Settings<T> = 'loading' | 'forbidden' | 'unavailable' | T

/** One settings resource: its list, read again after every save, and the save itself. */
export function useSettings<T extends object>(url: string, { path, fetch, navigate }: PageProps) {
  const [state, setState] = useState<Settings<T>>('loading')
  const [sending, setSending] = useState(false)

  const request = async (init?: RequestInit) => {
    const res = await fetch(url, init)
    if (res.status === 401) navigate(`/sign-in?return=${encodeURIComponent(path)}`)
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }

  const load = async () => {
    try {
      const { status, body } = await request()
      if (status === 200) setState(body as T)
      else if (status !== 401) setState(status === 403 ? 'forbidden' : 'unavailable')
    } catch {
      setState('unavailable')
    }
  }

  useEffect(() => void load(), [])

  const save = async (change: object): Promise<SaveResult> => {
    setSending(true)
    try {
      const headers = { 'content-type': 'application/json' }
      const init = { method: 'POST', headers, body: JSON.stringify(change) }
      const { status, body } = await request(init)
      if (status !== 200) return { ok: false, refusal: body }
      await load()
      return { ok: true, ...body }
    } catch {
      return { ok: false, refusal: {} }
    } finally {
      setSending(false)
    }
  }

  return { state, sending, save }
}
