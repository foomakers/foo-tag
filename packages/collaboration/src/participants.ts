import type { ConversationKey } from './input.js'

export interface ThreadParticipant extends ConversationKey {
  userId: string
}

export const QUEUED_PARTICIPANTS_SCHEMA = `CREATE TABLE IF NOT EXISTS queued_participants (
  team_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL, author_id TEXT NOT NULL,
  PRIMARY KEY(team_id, channel_id, thread_ts, author_id))`
