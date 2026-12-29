import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  FakeInstallationTokenProvider,
  FakeMcpServer,
  textResult,
  type FakeMcpOptions,
} from '@learnn/connectors/test-utils'
import { DockerLifecycle, type DockerPiProviderDeps } from '@learnn/execution'
import { FakeDockerRuntime } from '@learnn/execution/test-utils'
import { RealAnthropicClient } from '@learnn/session'
import { scriptCoordinator } from '@learnn/session/test-utils'
import { createLogger, plainText, type ConnectorDefinition } from '@learnn/shared'
import {
  FakeConversationPublisher,
  FakeQuestionPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'

type Lease = Awaited<ReturnType<DockerPiProviderDeps['connectorProxy']['open']>>

const docker = vi.hoisted(() => ({ wrap: (deps: unknown) => deps }))
// The provider needs a Docker daemon: only its container runtime and workspace are replaced.
vi.mock('@learnn/execution', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/execution')>()
  return {
    ...actual,
    createDockerPiFactory: (deps: DockerPiProviderDeps) =>
      actual.createDockerPiFactory(docker.wrap(deps) as DockerPiProviderDeps),
  }
})

const KEY = 'sentinel-key-value'
const MCP_URL = 'https://mcp.example.com/mcp'
const API = 'https://api.anthropic.com/v1/sessions'
const channelId = 'C1'
/** The Connector, tool and channel of the sandbox guides. */
const crm: ConnectorDefinition = {
  ...{ id: 'crm', url: MCP_URL, keyRef: 'CRM_KEY' },
  readTools: ['get_account'],
  writeTools: [{ name: 'create_account' }],
  enabledWrites: [],
}
const input = { id: 'acme' }

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

/** The real composition; `sandbox` serves the Managed Agents API behind `fetch`. */
async function wire(
  env: NodeJS.ProcessEnv,
  sandbox: (url: string, init: RequestInit) => Response | Promise<Response>,
  {
    definition = crm,
    override = {},
  }: { definition?: ConnectorDefinition } & Pick<FakeMcpOptions, 'override'> = {},
) {
  for (const name of ['SANDBOX_PROVIDER', 'PI_CREDENTIAL_PROXY_SOCKET']) vi.stubEnv(name, undefined)
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const ports = sqlitePorts(db)
  const server = new FakeMcpServer({
    tools: [{ name: 'get_account' }, { name: 'create_account' }],
    onCall: () => textResult('Acme, active'),
    override,
  })
  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) =>
    String(url) === MCP_URL ? server.fetch(url, init) : sandbox(String(url), init),
  )
  const coordinator = scriptCoordinator({
    verdict: { verdict: 'needs-sandbox', confidence: 'high' },
  })
  vi.spyOn(RealAnthropicClient.prototype, 'complete').mockImplementation(
    coordinator.complete.bind(coordinator),
  )
  const logs: string[] = []
  const keyReads: string[] = []
  const publisher = new FakeConversationPublisher()
  const slack = recordingProgress()
  const client = {
    publisher: Object.assign(new FakeQuestionPublisher(), {
      addReaction: async () => {},
      publishInThread: publisher.publishInThread.bind(publisher),
    }),
    progress: slack.progress,
  }
  const channel = { channelId, repo: 'org/web', allowlist: ['U_HUMAN'], admins: [] }
  const config = makeTestConfig({
    ...{ connectors: [definition], channels: [{ ...channel, connectors: ['crm'] }] },
  })
  const core = await compose(
    config,
    createLogger('trace', { write: line => void logs.push(line) }),
    routeChat({ slack: client }),
    {
      env,
      githubTokens: new FakeInstallationTokenProvider({ ok: true, value: 'fixture' }),
      storage: () => ({ ports, dataDir: tmpdir() }),
      checkout: async () => ({
        ...{ commit: 'a'.repeat(40), githubTracker: false, adoption: '' },
        skills: { runnable: [], errors: [] },
      }),
      connectorKey: ref => {
        keyReads.push(ref)
        return KEY
      },
      recovery: false,
    },
  )
  const threadTs = '1700000000.000100'
  const event = makeChannelMessage({ channelId, threadTs, text: 'fix the login', addressed: true })
  /** The admin takes the channel off the Connector, as the console saves it. */
  const revoke = async () => {
    await ports.config.putConnector({ ...crm, channels: [] })
    keyReads.length = 0
  }
  const { audit } = ports.connectors
  const said = () => JSON.stringify([publisher.replies, slack.posts, slack.updates])
  const outside = async () => [...logs, JSON.stringify(await audit.list()), said()].join('\n')
  const run = () => core.dispatch(event)
  const stop = (jobId: string) => core.jobControl.provider.stop(jobId, channelId)
  return { run, stop, revoke, keyReads, audit, server, said, outside, event, threadTs }
}

const traced = ({ event, threadTs }: Awaited<ReturnType<typeof wire>>) => {
  const call = { channelId, threadTs, userId: event.userId, connector: 'crm', tool: 'get_account' }
  return [
    { ...call, outcome: 'ok' },
    { ...call, outcome: 'rejected-grant' },
  ]
}

/** A Managed Agents session that streams what `script` sends and records what it receives. */
function fakeSession(
  script: (s: { emit: (e: object) => void; result: () => Promise<unknown> }) => Promise<void>,
) {
  const bodies: string[] = []
  const results: unknown[] = []
  let waiting: ((result: unknown) => void) | undefined
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (e: object) =>
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`))
      const result = () => new Promise(resolve => (waiting = resolve))
      void script({ emit, result }).then(() => controller.close())
    },
  })
  const answer = (url: string, init: RequestInit) => {
    if (init.method === 'GET')
      return url.endsWith('/stream') ? new Response(stream) : Response.json({ data: [] })
    bodies.push(String(init.body))
    if (url === API) return Response.json({ id: 'sess-1' })
    const [sent] = JSON.parse(String(init.body)).events
    if (sent.type === 'user.custom_tool_result') {
      results.push(sent)
      waiting?.(sent)
    }
    return Response.json({})
  }
  return { answer, bodies, results }
}

const PI = { SANDBOX_PROVIDER: 'docker-pi', PI_IMAGE: 'learnn-pi:1.4.0' }
const MANAGED = {
  SANDBOX_PROVIDER: 'managed-agents',
  ANTHROPIC_AGENT_ID: 'agent',
  ANTHROPIC_ENVIRONMENT_ID: 'env',
}
const unexpected = () => {
  throw new Error('unexpected request')
}

/** docker-pi over a fake runtime; `started` is the Connector lease of its job. */
async function fakeDocker() {
  const root = await mkdtemp(join(tmpdir(), 'sc-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const runtime = new FakeDockerRuntime()
  const started = Promise.withResolvers<Lease>()
  docker.wrap = deps => {
    // This fixture has no checkout or object store.
    const {
      connectorProxy,
      settle: _archive,
      patches: _patches,
      ...rest
    } = deps as DockerPiProviderDeps
    void _archive
    void _patches
    return {
      ...rest,
      lifecycle: new DockerLifecycle(runtime),
      prepareWorkspace: async () => join(root, 'job'),
      connectorProxy: {
        open: async (...args: Parameters<typeof connectorProxy.open>) => {
          const lease = await connectorProxy.open(...args)
          const { activate } = lease
          return {
            ...lease,
            activate: (job: string) => {
              activate(job)
              started.resolve(lease)
            },
          }
        },
      },
    }
  }
  return { runtime, started }
}

describe('a granted call, then a revocation during the run', () => {
  it.each(['sandbox-docker', 'sandbox-managed-agents'])('is what the guide %s shows', guide => {
    const page = `../../../website/content/docs/operations/${guide}.mdx`
    const text = readFileSync(new URL(page, import.meta.url), 'utf8')
    expect(text).toContain(
      `| \`crm__get_account\` with \`${JSON.stringify(input)}\` | \`Acme, active\` | \`ok\` |`,
    )
    expect(text).toContain(
      '| error: `tool crm__get_account is not available` | `rejected-grant`, key not read |',
    )
  })

  it('Managed Agents: the worker answers the custom tool', async () => {
    let revoke = async () => {}
    const use = (id: string) => ({
      ...{ type: 'agent.custom_tool_use', id, name: 'crm__get_account', input },
      evaluated_permission: 'allow',
    })
    const session = fakeSession(async ({ emit, result }) => {
      const first = result()
      emit(use('t1'))
      await first
      await revoke()
      const second = result()
      emit(use('t2'))
      await second
      emit({ type: 'session.status_idle', stop_reason: { type: 'end_turn' } })
    })
    const s = await wire(MANAGED, session.answer)
    revoke = s.revoke
    await s.run()

    const opened = JSON.parse(session.bodies[0]!)
    expect(
      opened.agent.tools.map((t: { type: string; name?: string }) => t.name ?? t.type),
    ).toEqual(['agent_toolset_20260401', 'propose_memory', 'crm__get_account'])
    expect(session.results).toMatchObject([
      { custom_tool_use_id: 't1', content: [{ text: 'Acme, active' }] },
      {
        ...{ custom_tool_use_id: 't2', is_error: true },
        content: [{ text: 'tool crm__get_account is not available' }],
      },
    ])
    expect(await s.audit.list()).toMatchObject(traced(s))
    expect(s.keyReads).toEqual([])
    expect(s.server.calls).toEqual(['get_account'])
    expect(session.bodies.join() + (await s.outside())).not.toContain(KEY)
  })

  it("pi: the job's own socket reaches the same gateway", async () => {
    const { runtime, started } = await fakeDocker()
    const s = await wire(PI, unexpected)
    const running = s.run()
    const lease = await started.promise
    const call = { method: 'call', params: { name: 'crm__get_account', input } }
    expect(await ask(lease, call)).toEqual({ ok: true, content: 'Acme, active' })
    await s.revoke()
    const content = 'tool crm__get_account is not available'
    expect(await ask(lease, call)).toEqual({ ok: false, content })
    expect(s.keyReads).toEqual([])
    const [[jobId, pi]] = [...runtime.pis] as [[string, { settle(): void }]]
    pi.settle()
    await running

    expect(await s.audit.list()).toMatchObject(traced(s))
    expect(s.server.calls).toEqual(['get_account'])
    // Auto-stop keeps the mount, never the capability. Stopping removes the socket too.
    expect(await ask(lease, call)).toEqual({ status: 403 })
    await s.stop(jobId)
    await expect(ask(lease, call)).rejects.toThrow()
    const inside = JSON.stringify([runtime.created, runtime.commands.get(jobId)])
    expect(inside + (await s.outside())).not.toContain(KEY)
  })
})

describe('a write left uncertain', () => {
  const failing = {
    definition: { ...crm, enabledWrites: ['create_account'] },
    override: { 'tools/call': () => new Response(null, { status: 502 }) },
  }
  const name = 'crm__create_account'
  const notice = '#1 `crm.create_account` — no lookup: check by hand'

  it('Managed Agents: is stated in the thread, whatever the model says', async () => {
    const session = fakeSession(async ({ emit, result }) => {
      const answered = result()
      const allowed = { evaluated_permission: 'allow' }
      emit({ type: 'agent.custom_tool_use', id: 't1', name, input, ...allowed })
      await answered
      emit({ type: 'agent.message', content: [{ type: 'text', text: 'All done.' }] })
      emit({ type: 'session.status_idle', stop_reason: { type: 'end_turn' } })
    })
    const s = await wire(MANAGED, session.answer, failing)
    await s.run()
    expect(s.said()).toContain('All done.')
    expect(plainText(s.said())).toContain(notice)
  })

  it.each(['settles', 'is stopped'])('pi: is stated in the thread when the run %s', async end => {
    const { runtime, started } = await fakeDocker()
    const s = await wire(PI, unexpected, failing)
    const running = s.run()
    const lease = await started.promise
    const call = { method: 'call', params: { name, input } }
    expect(await ask(lease, call)).toMatchObject({ ok: false })
    const [[jobId, pi]] = [...runtime.pis] as [[string, { settle(): void }]]
    if (end === 'settles') pi.settle()
    else await s.stop(jobId)
    await running
    if (end === 'settles') await s.stop(jobId)
    expect(plainText(s.said())).toContain(notice)
  })
})

function ask({ socket, token }: Lease, message: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const headers = { authorization: `Bearer ${token}` }
    const to = { socketPath: socket.hostPath, path: '/', method: 'POST', headers }
    const req = request(to, res => {
      let body = ''
      res
        .on('data', chunk => (body += chunk))
        .on('end', () =>
          resolve(res.statusCode === 200 ? JSON.parse(body).result : { status: res.statusCode }),
        )
    })
    req.on('error', reject).end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...message }))
  })
}
