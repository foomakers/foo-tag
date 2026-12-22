import { parseTrackerId, isTrackerId, type TrackerId } from '@learnn/shared'
import { type Db } from '@learnn/storage-sqlite'

/** The tracker a channel answered in its thread, persisted across restarts. */
export class ChannelTrackerStore {
  constructor(private readonly db: Db) {}

  get(teamId: string, channelId: string): TrackerId | undefined {
    const row = this.db
      .prepare('SELECT tracker FROM channel_trackers WHERE team_id = ? AND channel_id = ?')
      .get(teamId, channelId) as { tracker: string } | undefined
    const id = row && parseTrackerId(row.tracker)
    return id && isTrackerId(id) ? id : undefined
  }

  set(teamId: string, channelId: string, tracker: TrackerId): void {
    this.db
      .prepare(
        `INSERT INTO channel_trackers (team_id, channel_id, tracker) VALUES (?, ?, ?)
         ON CONFLICT(team_id, channel_id) DO UPDATE SET tracker = excluded.tracker, updated_at = datetime('now')`,
      )
      .run(teamId, channelId, tracker)
  }
}
