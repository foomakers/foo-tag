import type { ConsoleUser } from '@learnn/shared'
import {
  addMarketplace,
  listMarketplaces,
  pinMarketplace,
  previewUpdate,
  setPluginScope,
  type MarketplaceRefusal,
  type MarketplacesDeps,
} from '../marketplaces.js'

const OPERATIONS = {
  'GET /api/marketplaces': listMarketplaces,
  'POST /api/marketplaces': addMarketplace,
  'PUT /api/marketplaces/plugins': setPluginScope,
  'POST /api/marketplaces/preview': previewUpdate,
  'PUT /api/marketplaces/pin': pinMarketplace,
} as const
export type MarketplaceRoute = keyof typeof OPERATIONS

export const isMarketplaceRoute = (name: string): name is MarketplaceRoute =>
  Object.hasOwn(OPERATIONS, name)

type Answer = [status: number, body: unknown]

const STATUS: Record<Exclude<MarketplaceRefusal['status'], 'unreadable'>, number> = {
  'org-admin-required': 403,
  invalid: 400,
  unknown: 404,
  'already-added': 409,
  'changed-meanwhile': 409,
  unsupported: 422,
  'unknown-channel': 422,
}

const code = (reason: string) => reason.replaceAll('-', '_')

type Unreadable = Extract<MarketplaceRefusal, { status: 'unreadable' }>

function unreadable({ why }: Unreadable): Answer {
  const error = code(why.reason)
  if (why.reason !== 'app-missing') return [422, { error }]
  return [422, { error, cause: why.cause, installUrl: why.installUrl }]
}

/** The actor is the session's account, never taken from the body. */
export async function marketplacesAnswer(
  deps: MarketplacesDeps,
  actor: ConsoleUser,
  { route, body }: { route: MarketplaceRoute; body: unknown },
): Promise<Answer> {
  const outcome = await OPERATIONS[route](deps, actor.id, body)
  if (outcome.status === 'saved') return [200, outcome]
  if (outcome.status === 'listed' || outcome.status === 'previewed') {
    const { status, ...answer } = outcome
    void status
    return [200, answer]
  }
  if (outcome.status === 'unreadable') return unreadable(outcome)
  return [STATUS[outcome.status], { error: code(outcome.status) }]
}
