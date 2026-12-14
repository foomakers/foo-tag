import { connectorFor, type DeclaredTracker } from '@learnn/connectors'
import type { TrackerId, TrackerResolution } from '@learnn/shared'

export interface TrackerContext {
  teamId: string
  channelId: string
  repoRoot: string
}

export interface TrackerResolverDeps {
  readDeclared(repoRoot: string): DeclaredTracker
  remembered: {
    get(teamId: string, channelId: string): TrackerId | undefined
    set(teamId: string, channelId: string, tracker: TrackerId): void
  }
  /** Raises the thread question; the write is held until it is answered. */
  ask(ctx: TrackerContext): void
}

/** Precedence: repository declaration → channel's remembered answer → ask in the thread. */
export function resolveTracker(deps: TrackerResolverDeps, ctx: TrackerContext): TrackerResolution {
  const declared = deps.readDeclared(ctx.repoRoot)
  if (declared !== 'none' && declared !== 'unreadable')
    return { kind: 'declared', tracker: declared }
  // An unreadable declaration is never guessed: the remembered answer or the question decides.
  const remembered = deps.remembered.get(ctx.teamId, ctx.channelId)
  if (remembered) return { kind: 'remembered', tracker: remembered }
  deps.ask(ctx)
  return { kind: 'ask' }
}

/** Persist a valid thread answer so later refinements in the channel skip the question. */
export function rememberTracker(
  deps: TrackerResolverDeps,
  ctx: TrackerContext,
  tracker: TrackerId,
) {
  deps.remembered.set(ctx.teamId, ctx.channelId, tracker)
}

export type RefinementRoute =
  | { kind: 'write'; tracker: 'github' }
  | { kind: 'hold' }
  | { kind: 'unavailable'; tracker: TrackerId; reason: string }

/** Where the refinement write goes; GitHub writes, Linear is a clear unavailable, ask holds. */
export function routeRefinement(resolution: TrackerResolution): RefinementRoute {
  if (resolution.kind === 'ask') return { kind: 'hold' }
  const c = connectorFor(resolution.tracker)
  return c.kind === 'available'
    ? { kind: 'write', tracker: c.tracker }
    : { kind: 'unavailable', tracker: c.tracker, reason: c.reason }
}
