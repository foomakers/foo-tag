export interface JobConversation {
  teamId?: string | undefined
  channelId: string
  threadTs: string
}

/** Job state and locks are local to one workspace, channel and thread. */
export function jobKey({ teamId, channelId, threadTs }: JobConversation): string {
  return JSON.stringify([teamId, channelId, threadTs])
}
