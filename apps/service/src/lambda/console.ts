import {
  completeSignIn,
  googleOverFetch,
  previewLink,
  requestLinkConfirmation,
  resolveSession,
  signOut,
  startSignIn,
  type GooglePort,
  type LinkConfirmation,
  type LinkPage,
  type RepositoryCheck,
  type SignInAttempt,
  type LinkChannelDeps,
  type TuneDeps,
} from '@learnn/collaboration'
import type { DockerBuildRuntime } from '@learnn/execution'
import {
  createLogger,
  dashboardSchema,
  isTelegramChat,
  loadConsoleConfig,
  loadLinkConfig,
  loadOrgAdmins,
  seedBindings,
  seedPi,
  type AllowlistStore,
  type ConsoleConfig,
  type ConsoleIdentityStore,
  type ConsoleUser,
  type ConfigStore,
  type Dashboard,
  type IdentityLinkStore,
  type LinkConfig,
  type Logger,
  type OrgRoleStore,
  type SecretStore,
  type ThreadSettingsStore,
} from '@learnn/shared'
import { createBootstrap, ssmSecrets, type BootstrapDeps, type Bootstrapped } from './bootstrap.js'
import { agentsAnswer, agentTarget, isAgentsRoute, type AgentsDeps } from './console-agents.js'
import {
  channelLookups,
  channelsAnswer,
  isChannelRoute,
  offeredNow,
  type Offered,
} from './console-channels.js'
import { dashboardReader } from './console-dashboard.js'
import {
  defaultEnvironmentAnswer,
  environmentsAnswer,
  saveEnvironmentAnswer,
} from './console-environments.js'
import {
  isMarketplaceRoute,
  marketplacesAnswer,
  type MarketplaceRoute,
} from './console-marketplaces.js'
import {
  isSettingsRoute,
  settingsAnswer,
  settingsDeps,
  type SettingsDeps,
} from './console-settings.js'
import { isSetupRoute, setupAnswer, setupDeps, type GuidedSetupDeps } from './console-setup.js'
import { platformOf, rolesAnswer, usersAnswer } from './console-roles.js'
import { tuneSaveAnswer, tuneViewAnswer } from './console-tune.js'
import { conversationGroup, pluginSync, sqsQueue, type Queue } from './queue.js'
import { repositoryCheckFor } from '../github-access.js'
import { consoleGitHub } from '../github-source.js'
import { marketplaceReader, type MarketplacesDeps } from '../marketplaces.js'
import { repositoriesReader, type ChannelRepositoriesReader } from '../repositories.js'
import { KEYS_PATH_ENV, ssmKeys } from './ssm-secrets.js'
import { environmentDeps, type EnvironmentConfig } from '../environments.js'
import { tuneScopes } from '../tune-scope.js'

/** The Function URL request (payload v2), reduced to what the console reads. */
export interface ConsoleRequest {
  rawPath: string
  rawQueryString: string
  /** Lower-case names. */
  headers: Record<string, string | undefined>
  /** `name=value` pairs. */
  cookies?: string[] | undefined
  requestContext: { http: { method: string } }
  body?: string | undefined
  isBase64Encoded?: boolean | undefined
}

export interface ConsoleResponse {
  statusCode: number
  headers?: Record<string, string>
  body?: string
  cookies?: string[]
}

export interface ConsoleDeps {
  config: ConsoleConfig
  store: ConsoleIdentityStore
  orgRoles: OrgRoleStore
  allowlist: AllowlistStore
  /** The linked channels: the console adds to them. */
  bindings: Pick<ConfigStore, 'listBindings' | 'getBinding' | 'addBinding'>
  /** Finds a channel on each client the service runs. */
  lookups: () => Promise<LinkChannelDeps['lookups']>
  /** The allowed repositories of a channel and its default. */
  repositories: ChannelRepositoriesReader
  /** Whether the service reaches a repository; missing without a GitHub App. */
  repositoryCheck?: RepositoryCheck | undefined
  channelDefaults: Pick<
    ConfigStore,
    'getChannelDefaults' | 'putChannelDefaults' | 'listChannelDefaults'
  >
  environments: EnvironmentConfig
  agents?: AgentsDeps
  /** Missing ⇒ the page is unavailable. */
  marketplaces?: Pick<MarketplacesDeps, 'store' | 'read' | 'changed'> | undefined
  /** Asked on every use: the console changes models and Connectors at any time. */
  offered: () => Promise<Offered>
  google: GooglePort
  /** Epoch ms. */
  now: () => number
  logger: Logger
  links: IdentityLinkStore
  /** Missing ⇒ linking is off. */
  link?: LinkConfig | undefined
  /** The chat queue: the worker raises the confirmation question and applies a Tune save. */
  queue?: Queue | undefined
  /** Missing ⇒ the stack has no path for keys: both settings pages are unavailable. */
  settings?: (() => Promise<SettingsDeps>) | undefined
  /** Missing ⇒ no path for keys or no ingress address: guided setup is unavailable. */
  setup?: GuidedSetupDeps | undefined
  /** The dashboard as the account may see it. */
  dashboard: (accountId: string) => Promise<Dashboard>
  /** Read only: the worker writes them. */
  threads: Pick<ThreadSettingsStore, 'getThreadSettings'>
  tuneScope: TuneDeps['scopeOf']
}

type Handler = (req: ConsoleRequest) => Promise<ConsoleResponse>

const START = 'GET /api/auth/start'
const CALLBACK = 'GET /api/auth/callback'
const PREVIEW = 'POST /api/link/preview'
const CONFIRM = 'POST /api/link/confirm'
const DASHBOARD = 'GET /api/dashboard'
const TUNE_VIEW = 'POST /api/tune/view'
const TUNE_SAVE = 'POST /api/tune/save'
const USERS = 'GET /api/users'
const ROLES = 'POST /api/roles'
const ENVIRONMENTS = 'GET /api/environments'
const ENVIRONMENT_SAVE = 'PUT /api/environments'
const ENVIRONMENT_DEFAULT = 'PUT /api/environments/default'
const SESSION_COOKIE = '__Host-footag_session'
const ATTEMPT_COOKIE = '__Host-footag_attempt'
const ATTEMPT_SECONDS = 600

const routeOf = (req: ConsoleRequest) => `${req.requestContext.http.method} ${req.rawPath}`

const setCookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`

const readCookie = (req: ConsoleRequest, name: string) =>
  req.cookies?.find(c => c.startsWith(`${name}=`))?.slice(name.length + 1)

const redirect = (location: string, cookies: string[] = []): ConsoleResponse => ({
  statusCode: 302,
  headers: { location, 'cache-control': 'no-store' },
  cookies,
})

const json = (statusCode: number, body: unknown): ConsoleResponse => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
})

const retryPath = (returnTo = '/') =>
  `/sign-in?error=retry${returnTo === '/' ? '' : `&return=${encodeURIComponent(returnTo)}`}`

/** A path on the console itself; anything a browser would resolve elsewhere becomes `/`. */
function returnPath(value: string | null): string {
  const base = 'https://console.invalid'
  if (!value || !URL.canParse(value, base)) return '/'
  const { origin, pathname, search, hash } = new URL(value, base)
  return origin === base && !pathname.startsWith('//') ? pathname + search + hash : '/'
}

const requestedPath = (req: ConsoleRequest) =>
  returnPath(new URLSearchParams(req.rawQueryString).get('return'))

function readAttempt(req: ConsoleRequest): (SignInAttempt & { returnTo: string }) | undefined {
  try {
    const attempt = JSON.parse(
      Buffer.from(readCookie(req, ATTEMPT_COOKIE) ?? '', 'base64url').toString(),
    ) as SignInAttempt & { returnTo: string }
    const { state, nonce, verifier, returnTo } = attempt
    if (![state, nonce, verifier, returnTo].every(v => v && typeof v === 'string')) return undefined
    return { ...attempt, returnTo: returnPath(returnTo) }
  } catch {
    return undefined
  }
}

function start({ config }: ConsoleDeps, req: ConsoleRequest): ConsoleResponse {
  const { attempt, url } = startSignIn(config)
  const value = JSON.stringify({ ...attempt, returnTo: requestedPath(req) })
  return redirect(url, [
    setCookie(ATTEMPT_COOKIE, Buffer.from(value).toString('base64url'), ATTEMPT_SECONDS),
  ])
}

async function callback(deps: ConsoleDeps, req: ConsoleRequest): Promise<ConsoleResponse> {
  const attempt = readAttempt(req)
  const query = new URLSearchParams(req.rawQueryString)
  const result = await completeSignIn({ ...deps, now: deps.now() }, attempt, {
    state: query.get('state') ?? undefined,
    code: query.get('code') ?? undefined,
    error: query.get('error') ?? undefined,
  })
  const cleared = setCookie(ATTEMPT_COOKIE, '', 0)
  if (result.kind === 'refused')
    return redirect(result.reason === 'retry' ? retryPath(attempt?.returnTo) : '/access-refused', [
      cleared,
    ])
  return redirect(attempt?.returnTo ?? '/', [
    cleared,
    setCookie(SESSION_COOKIE, result.token, deps.config.sessionHours * 3600),
  ])
}

function jsonBody(req: ConsoleRequest): unknown {
  try {
    const raw = req.isBase64Encoded ? Buffer.from(req.body ?? '', 'base64').toString() : req.body
    return JSON.parse(raw ?? '')
  } catch {
    return undefined
  }
}

function linkToken(req: ConsoleRequest): string | undefined {
  const { token } = (jsonBody(req) ?? {}) as { token?: unknown }
  return typeof token === 'string' ? token : undefined
}

const linkAnswer = (page: LinkPage): ConsoleResponse => {
  if (page.status !== 'refused') {
    const { teamId, userId } = page.user
    return json(200, { status: page.status, user: { id: userId, platform: platformOf(teamId) } })
  }
  return page.reason === 'invalid'
    ? json(400, { error: 'invalid_link' })
    : json(409, { error: 'already_linked' })
}

/** The account is the session's, never the request's. */
async function link(
  { links, link: config, queue, now }: ConsoleDeps,
  req: ConsoleRequest,
  user: ConsoleUser,
): Promise<ConsoleResponse> {
  if (!config || !queue) return json(503, { error: 'unavailable' })
  const token = linkToken(req)
  if (!token) return json(400, { error: 'invalid_link' })
  const account = { id: user.id, email: user.email }
  const handOff = (confirmation: LinkConfirmation) =>
    queue.send({
      message: { kind: 'link-confirmation', confirmation },
      groupId: conversationGroup({ ...confirmation, ts: confirmation.threadTs }),
      deduplicationId: `link-${confirmation.tokenId}`,
    })
  const deps = { store: links, config, now, handOff }
  return linkAnswer(
    routeOf(req) === PREVIEW
      ? await previewLink(deps, token, account)
      : await requestLinkConfirmation(deps, token, account),
  )
}

async function tune(
  deps: ConsoleDeps,
  req: ConsoleRequest,
  user: ConsoleUser,
): Promise<ConsoleResponse> {
  const { links, allowlist, link: config, queue, now, threads, tuneScope: scopeOf } = deps
  if (!config || !queue) return json(503, { error: 'unavailable' })
  const access = {
    ...{ links, allowlist, config, now, threads, channels: deps.channelDefaults, scopeOf },
    repositories: deps.repositories,
    access: deps.repositoryCheck,
    environments: deps.environments,
  }
  const body = jsonBody(req)
  return json(
    ...(routeOf(req) === TUNE_VIEW
      ? await tuneViewAnswer(access, user, body)
      : await tuneSaveAnswer(access, queue, user, body)),
  )
}

async function environments(
  deps: ConsoleDeps,
  req: ConsoleRequest,
  user: ConsoleUser,
): Promise<ConsoleResponse> {
  const { orgRoles, allowlist, links: identityLinks, logger } = deps
  const access = { ...deps.environments, roles: { orgRoles, allowlist, identityLinks }, logger }
  const name = routeOf(req)
  if (name === ENVIRONMENTS) return json(...(await environmentsAnswer(access, user)))
  const answer = name === ENVIRONMENT_SAVE ? saveEnvironmentAnswer : defaultEnvironmentAnswer
  return json(...(await answer(access, user, jsonBody(req))))
}

async function signedIn(
  deps: ConsoleDeps,
  req: ConsoleRequest,
  token: string,
  user: ConsoleUser,
): Promise<ConsoleResponse> {
  const name = routeOf(req)
  if (name === 'GET /api/session')
    return json(200, { user: { email: user.email, name: user.name } })
  if (name === 'POST /api/auth/sign-out') {
    await signOut(deps.store, token)
    return {
      statusCode: 204,
      headers: { 'cache-control': 'no-store' },
      cookies: [setCookie(SESSION_COOKIE, '', 0)],
    }
  }
  if (name === PREVIEW || name === CONFIRM) return link(deps, req, user)
  if (name === DASHBOARD) return json(200, dashboardSchema.parse(await deps.dashboard(user.id)))
  if (name === TUNE_VIEW || name === TUNE_SAVE) return tune(deps, req, user)
  return adminRoutes(deps, req, user)
}

async function marketplaces(
  { marketplaces: own, bindings, logger, orgRoles, allowlist, links: identityLinks }: ConsoleDeps,
  route: MarketplaceRoute,
  req: ConsoleRequest,
  user: ConsoleUser,
): Promise<ConsoleResponse> {
  if (!own) return json(503, { error: 'unavailable' })
  const channels = async () =>
    (await bindings.listBindings()).map(({ channelId: id, name }) => ({
      ...{ id, name },
      platform: isTelegramChat(id) ? 'Telegram' : 'Slack',
    }))
  const deps = { ...own, roles: { orgRoles, allowlist, identityLinks }, channels, logger }
  return json(...(await marketplacesAnswer(deps, user, { route, body: jsonBody(req) })))
}

async function adminRoutes(
  deps: ConsoleDeps,
  req: ConsoleRequest,
  user: ConsoleUser,
): Promise<ConsoleResponse> {
  const name = routeOf(req)
  const { orgRoles, allowlist, links: identityLinks } = deps
  const stores = { orgRoles, allowlist, identityLinks }
  if (isAgentsRoute(name)) {
    const request = { route: name, body: jsonBody(req) }
    return json(...(await agentsAnswer(stores, deps.agents, user, request)))
  }
  if (isSettingsRoute(name)) {
    const request = { route: name, body: jsonBody(req) }
    return json(...(await settingsAnswer(stores, await deps.settings?.(), user, request)))
  }
  if (isSetupRoute(name)) {
    const request = { route: name, body: jsonBody(req) }
    return json(...(await setupAnswer(stores, deps.setup, user, request)))
  }
  if (isChannelRoute(name)) {
    const { bindings, lookups, channelDefaults: defaults, environments, offered, logger } = deps
    const access = deps.repositoryCheck
    const shown = { defaults, environments, offered, access }
    const channels = { roles: stores, bindings, lookups, ...shown, logger }
    return json(...(await channelsAnswer(channels, user, { route: name, body: jsonBody(req) })))
  }
  if (isMarketplaceRoute(name)) return marketplaces(deps, name, req, user)
  if ([USERS, ROLES].includes(name)) {
    const channels = (await deps.bindings.listBindings()).map(b => b.channelId)
    const roles = { stores, channels }
    return json(
      ...(name === USERS
        ? await usersAnswer(roles, user)
        : await rolesAnswer(roles, user, jsonBody(req))),
    )
  }
  if ([ENVIRONMENTS, ENVIRONMENT_SAVE, ENVIRONMENT_DEFAULT].includes(name))
    return environments(deps, req, user)
  return json(404, { error: 'not found' })
}

async function route(deps: ConsoleDeps, req: ConsoleRequest): Promise<ConsoleResponse> {
  const name = routeOf(req)
  if (name === START) return start(deps, req)
  if (name === CALLBACK) return callback(deps, req)

  const token = readCookie(req, SESSION_COOKIE)
  const user = await resolveSession(deps.store, token, deps.now())
  if (!token || !user) return json(401, { error: 'unauthorized' })
  if (req.requestContext.http.method !== 'GET' && req.headers['origin'] !== deps.config.url)
    return json(403, { error: 'forbidden' })
  return signedIn(deps, req, token, user)
}

/** Log and answer a failure. Only the error's name and message: the request holds codes and tokens. */
function failed(logger: Logger, req: ConsoleRequest, error: unknown): ConsoleResponse {
  const cause = error instanceof Error ? error : new Error('unknown')
  logger.error({ error: cause.name, message: cause.message }, 'Console request failed')
  const name = routeOf(req)
  if (name === START) return redirect(retryPath(requestedPath(req)))
  if (name === CALLBACK)
    return redirect(retryPath(readAttempt(req)?.returnTo), [setCookie(ATTEMPT_COOKIE, '', 0)])
  return json(503, { error: 'unavailable' })
}

/** Console API (ADR-015): every route but the two sign-in ones needs a valid session. */
export function createConsoleApi(deps: ConsoleDeps): Handler {
  return async req => {
    try {
      return await route(deps, req)
    } catch (error) {
      return failed(deps.logger, req, error)
    }
  }
}

interface ConsoleHandlerOptions {
  agentRuntime?: DockerBuildRuntime
  queue?: Queue
  keys?: SecretStore | undefined
  logger?: Logger
  fetch?: typeof globalThis.fetch
  /** Separate from the console's fetch. Omitted in production. */
  openCodeGoTransport?: typeof globalThis.fetch
  lookups?: LinkChannelDeps['lookups']
}

/** Shown before any worker started; what the console saved stays. */
async function seed({ env, ports, config }: Bootstrapped): Promise<void> {
  await ports.collaboration.orgRoles.seedOrgAdmins(loadOrgAdmins(env))
  for (const definition of config.connectors ?? []) await ports.config.seedConnector(definition)
  await seedBindings(ports.config, config.channels)
  await seedPi(ports.config, config.piImage)
}

const marketplaceDeps = (
  { config, ports }: Bootstrapped,
  github: ReturnType<typeof consoleGitHub>,
  queue: Queue | undefined,
): ConsoleDeps['marketplaces'] => ({
  store: ports.config,
  read: marketplaceReader(config, github),
  changed: async ({ repo }) => queue?.send(pluginSync(repo)),
})

/** Success is memoized per container; a failure is retried from SSM, so a fixed setting needs no redeploy. */
export function createConsoleHandler(
  bootstrapDeps: BootstrapDeps,
  options: ConsoleHandlerOptions = {},
): Handler {
  const { keys, logger = createLogger(), fetch = globalThis.fetch, lookups } = options
  let api: Handler | undefined
  const init = async (): Promise<Handler> => {
    const boot = await createBootstrap({ ...bootstrapDeps, seed: false })()
    const { env, ports, config: chat } = boot
    const config = loadConsoleConfig(env)
    await seed(boot)
    const queueUrl = env['QUEUE_URL']
    const queue = options.queue ?? (queueUrl ? sqsQueue(queueUrl) : undefined)
    const github = consoleGitHub(chat, ports.config, keys)
    return createConsoleApi({
      config,
      store: ports.collaboration.consoleIdentity,
      orgRoles: ports.collaboration.orgRoles,
      allowlist: ports.collaboration.allowlist,
      bindings: ports.config,
      lookups: lookups ? async () => lookups : channelLookups(chat, ports.config, keys),
      repositories: repositoriesReader(chat, ports.config),
      repositoryCheck: repositoryCheckFor(chat, github),
      channelDefaults: ports.config,
      environments: environmentDeps(chat, ports.config, keys && options.openCodeGoTransport),
      agents: { store: ports.config, target: agentTarget(options.agentRuntime, queue) },
      offered: offeredNow(ports.config, chat),
      google: googleOverFetch(config),
      now: Date.now,
      logger,
      links: ports.collaboration.identityLinks,
      link: loadLinkConfig(env),
      queue,
      marketplaces: marketplaceDeps(boot, github, queue),
      settings: keys && (() => settingsDeps(boot, keys, logger, options.openCodeGoTransport)),
      setup: keys && setupDeps(boot, keys, { logger, fetch }),
      dashboard: dashboardReader(boot, keys, { fetch, logger }),
      threads: ports.collaboration.threadSettings,
      tuneScope: tuneScopes(chat, ports.config),
    })
  }
  return async req => {
    try {
      api ??= await init()
    } catch (error) {
      return failed(logger, req, error)
    }
    return api(req)
  }
}

const keysPath = process.env[KEYS_PATH_ENV]

/** Lambda Function URL entry. */
export const handler = createConsoleHandler(
  { env: process.env, secrets: ssmSecrets() },
  { keys: keysPath ? ssmKeys(keysPath) : undefined },
)
