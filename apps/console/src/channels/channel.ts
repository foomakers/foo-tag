import type { Request } from '../page'

export interface Person {
  /** Chat user id. */
  id: string
  name?: string
}

/** What names a channel, and who may use the bot there. */
export interface ChannelAccess {
  channelId: string
  name?: string
  platform: string
  editable: boolean
  admins: Person[]
  allowlist: Person[]
}

export const FAILED = 'Modifica non riuscita. Riprova tra poco.'

export const CLIENTS = { slack: 'Slack', telegram: 'Telegram' }
export type Client = keyof typeof CLIENTS

export const channelName = ({
  channelId,
  name,
  platform,
}: Pick<ChannelAccess, 'channelId' | 'name' | 'platform'>) =>
  name ? `${platform === 'Slack' ? '#' : ''}${name}` : channelId

export const personName = ({ id, name }: Person) => (name ? `${name} (${id})` : id)

/** Status 0 when the server did not answer. */
export async function send(
  request: Request,
  method: 'POST' | 'PUT',
  url: string,
  body: object,
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const headers = { 'content-type': 'application/json' }
    const answer = await request(url, { method, headers, body: JSON.stringify(body) })
    return { status: answer.status, body: answer.body as Record<string, unknown> }
  } catch {
    return { status: 0, body: {} }
  }
}
