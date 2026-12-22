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
    get(teamId: string, channelId: string): Promise<TrackerId | undefined>
    set(teamId: string, channelId: string, tracker: TrackerId): Promise<void>
  }
  /** Raises the thread question; the write is held until it is answered. */
  ask(ctx: TrackerContext): void
}

/** Precedence: repository declaration → channel's remembered answer → ask in the thread. */
export async function resolveTracker(
  deps: TrackerResolverDeps,
  ctx: TrackerContext,
): Promise<TrackerResolution> {
  const declared = deps.readDeclared(ctx.repoRoot)
  if (declared !== 'none' && declared !== 'unreadable')
    return { kind: 'declared', tracker: declared }
  // An unreadable declaration is never guessed: the remembered answer or the question decides.
  const remembered = await deps.remembered.get(ctx.teamId, ctx.channelId)
  if (remembered) return { kind: 'remembered', tracker: remembered }
  deps.ask(ctx)
  return { kind: 'ask' }
}

/** Persist a valid thread answer so later refinements in the channel skip the question. */
export async function rememberTracker(
  deps: TrackerResolverDeps,
  ctx: TrackerContext,
  tracker: TrackerId,
) {
  await deps.remembered.set(ctx.teamId, ctx.channelId, tracker)
}

export type RefinementRoute =
  | { kind: 'write'; tracker: TrackerId; team?: string }
  | { kind: 'hold' }
  | { kind: 'unavailable'; tracker: TrackerId; reason: string }

/** Where the refinement write goes; a declared tracker writes, ask holds. */
export function routeRefinement(resolution: TrackerResolution): RefinementRoute {
  if (resolution.kind === 'ask') return { kind: 'hold' }
  return { kind: 'write', tracker: connectorFor(resolution.tracker).tracker }
}
