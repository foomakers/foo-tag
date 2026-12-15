import type { TrackerId } from '@learnn/shared'

export type TrackerConnector = { readonly kind: 'available'; readonly tracker: TrackerId }

/** Both supported trackers have a write connector. */
export function connectorFor(tracker: TrackerId): TrackerConnector {
  return { kind: 'available', tracker }
}
