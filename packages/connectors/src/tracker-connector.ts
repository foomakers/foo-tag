import type { TrackerId } from '@learnn/shared'

export type TrackerConnector =
  | { readonly kind: 'available'; readonly tracker: 'github' }
  | { readonly kind: 'unavailable'; readonly tracker: 'linear'; readonly reason: string }

/** Linear read/write belongs to epic #8: selected, but reported unavailable. */
export function connectorFor(tracker: TrackerId): TrackerConnector {
  switch (tracker) {
    case 'github':
      return { kind: 'available', tracker }
    case 'linear':
      return { kind: 'unavailable', tracker, reason: 'Linear is not available yet' }
  }
}
