import type { AppConfig } from './config.js'

const PROBE_TIMEOUT_MS = 3000

type Post<R> = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string> },
) => Promise<R>

export function slackAuthTest<R>(token: string, fetch: Post<R>): Promise<R> {
  return fetch('https://slack.com/api/auth.test', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  })
}

export interface ClientProbe {
  client: 'Slack' | 'Telegram'
  /** False when the client refuses the token or does not answer in time. */
  check: () => Promise<boolean>
}

/** One read-only call per configured chat client. Errors are dropped: Telegram's URL holds the token. */
export function clientProbes(
  { slack, telegram }: Pick<AppConfig, 'slack' | 'telegram'>,
  fetch: typeof globalThis.fetch,
): ClientProbe[] {
  const post = (url: string, init: RequestInit) =>
    fetch(url, { ...init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
  const answersOk = async (call: () => Promise<Response>) => {
    try {
      return ((await (await call()).json()) as { ok?: unknown }).ok === true
    } catch {
      return false
    }
  }
  const probes: ClientProbe[] = []
  if (slack)
    probes.push({
      client: 'Slack',
      check: () => answersOk(() => slackAuthTest(slack.botToken, post)),
    })
  if (telegram) {
    const url = `https://api.telegram.org/bot${telegram.botToken}/getMe`
    probes.push({
      client: 'Telegram',
      check: () => answersOk(() => post(url, { method: 'POST' })),
    })
  }
  return probes
}
