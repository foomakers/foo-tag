import { connectorFor, type DeclaredTracker } from '@learnn/connectors'
import type { TrackerId, TrackerResolution } from '@learnn/shared'

export interface TrackerContext {
  teamId: string
  channelId: string
  repo: string
  repoRoot: string
}

export interface TrackerResolverDeps {
  readDeclared(repoRoot: string): DeclaredTracker
  remembered: {
    get(teamId: string, channelId: string, repo: string): Promise<TrackerId | undefined>
    set(teamId: string, channelId: string, repo: string, tracker: TrackerId): Promise<void>
  }
  /** The tracker the operator configured for this repository. */
  configured?: TrackerId | undefined
  /** Used, instead of asking, for a repository that declares nothing. */
  fallback?: TrackerId | undefined
  /** Raises the thread question; the operation is held until it is answered. */
  ask(ctx: TrackerContext): void
}

/** Precedence: declaration → operator configuration → this repository's remembered answer → fallback → ask in the thread. */
export async function resolveTracker(
  deps: TrackerResolverDeps,
  ctx: TrackerContext,
): Promise<TrackerResolution> {
  const declared = deps.readDeclared(ctx.repoRoot)
  if (declared !== 'none' && declared !== 'unreadable')
    return { kind: 'declared', tracker: declared }
  // An unreadable declaration is never guessed: configuration, memory or the question decides.
  if (deps.configured) return { kind: 'configured', tracker: deps.configured }
  const remembered = await deps.remembered.get(ctx.teamId, ctx.channelId, ctx.repo)
  if (remembered) return { kind: 'remembered', tracker: remembered }
  if (deps.fallback && declared === 'none') return { kind: 'configured', tracker: deps.fallback }
  deps.ask(ctx)
  return { kind: 'ask' }
}

/** Persist a valid thread answer so later operations on the repository skip the question. */
export async function rememberTracker(
  deps: TrackerResolverDeps,
  ctx: TrackerContext,
  tracker: TrackerId,
) {
  await deps.remembered.set(ctx.teamId, ctx.channelId, ctx.repo, tracker)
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
