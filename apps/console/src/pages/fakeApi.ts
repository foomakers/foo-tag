/** The console API for page tests: lists answer in turn, the last one again; saves share one answer. */
export type Answer = { status: number; body?: unknown } | 'network error'

export function fakeApi(route: string, lists: Answer[], save: Answer) {
  const sent: Record<string, unknown>[] = []
  const user = { email: 'ada@example.com', name: 'Ada Rossi' }
  const answerOf = (url: string, init?: RequestInit): Answer => {
    if (url === '/api/session') return { status: 200, body: { user } }
    if (url !== route) return { status: 404 }
    if (init?.method === 'DELETE') {
      sent.push({ method: 'DELETE' })
      return save
    }
    if (init?.method !== 'POST') return (lists.length > 1 ? lists.shift() : lists[0]) as Answer
    sent.push(JSON.parse(String(init.body)))
    return save
  }
  const fetch = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const answer = answerOf(String(url), init)
    if (answer === 'network error') throw new TypeError('Failed to fetch')
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status })
  }
  return { fetch, sent }
}

/** jsdom has no modal dialogs: only opening and closing are stood in for. */
export function standInDialogs() {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true
  }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false
  }
}
