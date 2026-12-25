export const TRACKER_IDS = ['github', 'linear'] as const
export type TrackerId = (typeof TRACKER_IDS)[number]

export interface UnsupportedTracker {
  readonly unsupported: string
}

/** How a repository's tracker was resolved. `ask` holds the operation until a human answers. */
export type TrackerResolution =
  | { readonly kind: 'declared'; readonly tracker: TrackerId }
  | { readonly kind: 'configured'; readonly tracker: TrackerId }
  | { readonly kind: 'remembered'; readonly tracker: TrackerId }
  | { readonly kind: 'ask' }

/** Validate a raw value into a supported tracker, or a typed rejection. Never guesses. */
export function parseTrackerId(raw: string): TrackerId | UnsupportedTracker {
  const id = raw.trim().toLowerCase()
  return (TRACKER_IDS as readonly string[]).includes(id) ? (id as TrackerId) : { unsupported: raw }
}

export const isTrackerId = (v: TrackerId | UnsupportedTracker): v is TrackerId =>
  typeof v === 'string'
