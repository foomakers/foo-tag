import { openSession } from '@learnn/collaboration'
import type { DockerBuildRuntime } from '@learnn/execution'
import { createLogger } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { createConsoleHandler } from '../console.js'
import type { Queue, QueueEnvelope } from '../queue.js'

const admin = { id: 'a', email: 'admin@example.com', name: 'Ada' }
const channel = { id: 'b', email: 'channel@example.com', name: 'Bob' }
const member = { id: 'c', email: 'member@example.com', name: 'Cat' }
const origin = 'https://console.example'
const secret = 'sensitive-test-value'
const id = 'claude-code'
const version = '2.1.358'
const image = `foo-claude-code:${version}`
const pi = { id: 'pi', version: '1.4.0', state: 'active', default: true }
const claude = { id, version, default: false }
const install = { id, action: 'install' }
const retry = { id, action: 'retry' }
const disable = { id, action: 'disable' }
const list = 'GET /api/agents'
const change = 'POST /api/agents'
const environments = 'GET /api/environments'
const save = 'PUT /api/environments'
const fields = { name: 'Web', agent: id, provider: 'anthropic', model: 'claude-a' }

function docker(fail?: 'build' | 'ping') {
  const builds: { image: string; recipe: string }[] = []
  return {
    builds,
    ping: async () => {
      if (fail === 'ping') throw new Error(secret)
    },
    buildImage: async (image: string, recipe: string) => {
      builds.push({ image, recipe })
      if (fail === 'build' && builds.length === 1) throw new Error(secret)
    },
    imageVersion: async () => `${version} (Claude Code)`,
  }
}

async function setup(target: 'queue' | 'none' | DockerBuildRuntime = 'queue') {
  const { ports, close, db } = openSqliteStorage()
  onTestFinished(close)
  const { config, collaboration } = ports
  const { consoleIdentity, orgRoles, identityLinks, allowlist } = collaboration
  for (const user of [admin, channel, member]) await consoleIdentity.recordUser(user)
  await orgRoles.seedOrgAdmins([admin.email])
  await orgRoles.claimSeed(admin)
  await identityLinks.link({
    user: { teamId: 'T1', userId: 'U2' },
    generation: 0,
    account: channel,
  })
  await allowlist.add('C1', 'U2', 'admin')
  const sent: QueueEnvelope[] = []
  const queue: Queue = { send: async envelope => void sent.push(envelope) }
  const settings = {
    PI_IMAGE: 'example/pi:1.4.0',
    ANTHROPIC_API_KEY: secret,
    ANTHROPIC_MODEL: fields.model,
    FOO_TAG_ORG_ADMINS: admin.email,
    CONSOLE_GOOGLE_CLIENT_ID: 'client',
    CONSOLE_GOOGLE_CLIENT_SECRET: secret,
    CONSOLE_COMPANY_DOMAIN: 'example.com',
    CONSOLE_URL: origin,
  }
  const logs: string[] = []
  const api = createConsoleHandler(
    {
      env: { ENV_PARAMETER: '/p/env' },
      secrets: { read: async () => JSON.stringify(settings) },
      openPorts: async () => ports,
    },
    {
      logger: createLogger('trace', { write: line => void logs.push(line) }),
      ...(target === 'queue' && { queue }),
      ...(typeof target === 'object' && { agentRuntime: target }),
    },
  )
  const as = async (user?: typeof admin, from = origin) => {
    const session =
      user && (await openSession(consoleIdentity, user.id, { now: Date.now(), sessionHours: 8 }))
    return async (route: string, body?: unknown) => {
      const [method = '', rawPath = ''] = route.split(' ')
      const res = await api({
        rawPath,
        rawQueryString: '',
        headers: { origin: from },
        requestContext: { http: { method } },
        ...(session && { cookies: [`__Host-footag_session=${session.token}`] }),
        ...(body !== undefined && { body: JSON.stringify(body) }),
      })
      expect(JSON.stringify([res, logs, sent])).not.toContain(secret)
      return [res.statusCode, JSON.parse(res.body ?? 'null')] as const
    }
  }
  return { as, call: await as(admin), config, sent, queue, db }
}

it('lists the pinned Docker catalogue only, with pi active by default', async () => {
  const { call, config } = await setup()
  expect(await call(list)).toEqual([200, { agents: [pi, { ...claude, state: 'off' }] }])
  expect(await config.getAgent('pi')).toEqual({
    id: 'pi',
    image: 'example/pi:1.4.0',
    state: 'active',
    default: true,
  })
})

it('requires a session and same-origin writes', async () => {
  const { as, config, sent } = await setup()
  const anonymous = await as()
  expect((await anonymous(list))[0]).toBe(401)
  expect((await anonymous(change, install))[0]).toBe(401)
  expect((await (await as(admin, 'https://other.example'))(change, install))[0]).toBe(403)
  expect(await config.getAgent(id)).toBeUndefined()
  expect(sent).toEqual([])
})

it.each([channel, member])(
  'denies listing and all mutations to $name, even with a forged actor',
  async user => {
    const { as, config, sent } = await setup()
    const call = await as(user)
    const denied = [403, { error: 'org_admin_required' }]
    expect(await call(list)).toEqual(denied)
    for (const action of [install, retry, disable])
      expect(await call(change, { ...action, actorId: admin.id })).toEqual(denied)
    expect(await config.getAgent(id)).toBeUndefined()
    expect(sent).toEqual([])
  },
)

it('refuses unknown ids, recipes, invalid actions and invalid transitions without a claim', async () => {
  const { call, config, sent } = await setup()
  for (const body of [
    { id: 'managed-agents', action: 'install' },
    { id: 'other', action: 'install' },
    { ...install, image: 'custom', command: 'custom', dockerfile: secret },
    { id, action: 'activate' },
    null,
    disable,
    retry,
    { id: 'pi', action: 'disable' },
  ])
    expect([400, 409, 422]).toContain((await call(change, body))[0])
  expect(await config.getAgent(id)).toBeUndefined()
  expect(await config.getAgent('pi')).toMatchObject({ state: 'active', default: true })
  expect(sent).toEqual([])
})

it('queues one claim through the chat FIFO, hiding the attempt from the browser', async () => {
  const { call, config, sent } = await setup()
  expect((await call(change, install))[0]).toBe(200)
  const attempt = await config.getAgent(id)
  expect(attempt).toMatchObject({ state: 'installing', image, attemptId: expect.any(String) })
  if (attempt?.state !== 'installing') throw new Error('missing claim')
  expect(await call(list)).toEqual([200, { agents: [pi, { ...claude, state: 'installing' }] }])
  expect((await call(environments))[1].agents).not.toHaveProperty(id)
  expect(await call(save, fields)).toMatchObject([422, { field: 'agent' }])
  await call(change, install)
  await call(change, disable)
  expect(await config.getAgent(id)).toEqual(attempt)
  expect(sent).toEqual([
    {
      groupId: expect.any(String),
      deduplicationId: expect.stringContaining(attempt.attemptId),
      message: { kind: 'agent-build', build: id, id: attempt.attemptId },
    },
  ])
})

it('keeps a failed FIFO send retryable and redacts the cause', async () => {
  const { queue, sent, call } = await setup()
  const send = queue.send
  queue.send = async () => {
    throw new Error(secret)
  }
  await call(change, install)
  expect(await call(list)).toMatchObject([
    200,
    {
      agents: [
        pi,
        { ...claude, state: 'failed', reason: expect.stringMatching(/dispatch|queue/i) },
      ],
    },
  ])
  queue.send = send
  expect((await call(change, retry))[0]).toBe(200)
  expect(sent).toHaveLength(1)
})

it('builds on an explicit host, then retries the failed build with the pinned recipe', async () => {
  const runtime = docker('build')
  const { call, sent } = await setup(runtime)
  expect(await call(save, fields)).toMatchObject([422, { field: 'agent' }])
  await call(change, install)
  expect(await call(list)).toEqual([
    200,
    {
      agents: [pi, { ...claude, state: 'failed', reason: 'Image build failed' }],
    },
  ])
  expect((await call(environments))[1].agents).not.toHaveProperty(id)
  expect(await call(save, fields)).toMatchObject([422, { field: 'agent' }])
  expect((await call(change, retry))[0]).toBe(200)
  await call(change, install)
  expect(runtime.builds).toHaveLength(2)
  expect(runtime.builds[1]).toEqual({
    image,
    recipe: expect.stringContaining(`@anthropic-ai/claude-code@${version}`),
  })
  expect(await call(list)).toEqual([200, { agents: [pi, { ...claude, state: 'active' }] }])
  expect(sent).toEqual([])
})

it('offers active Claude Code only for Anthropic and invalidates saved environments on disable', async () => {
  const { call, config, sent } = await setup()
  await config.putAgent({ id, image, state: 'active', default: false }, undefined)
  expect((await call(environments))[1].agents[id]).toEqual([
    { provider: 'anthropic', models: [fields.model] },
  ])
  expect(await call(save, { ...fields, provider: 'openai' })).toMatchObject([
    422,
    { field: 'provider' },
  ])
  expect(await call(save, { ...fields, model: 'other' })).toMatchObject([422, { field: 'model' }])
  const [status, saved] = await call(save, fields)
  expect(status).toBe(200)
  const use = () => call('PUT /api/environments/default', { id: saved.id })
  expect((await use())[0]).toBe(200)
  expect((await call(change, disable))[0]).toBe(200)
  expect(await config.getAgent(id)).toMatchObject({ state: 'off', image })
  const [, view] = await call(environments)
  expect(view.agents).not.toHaveProperty(id)
  expect(view.environments).toMatchObject([
    { ...fields, orgDefault: true, invalid: { field: 'agent' } },
  ])
  expect(await use()).toMatchObject([422, { field: 'agent' }])
  expect(sent).toEqual([])
})

it('excludes an old active image and allows an admin to replace it with the pinned version', async () => {
  const { call, config } = await setup(docker())
  await config.putAgent(
    { id, image: 'foo-claude-code:old', state: 'active', default: false },
    undefined,
  )
  expect((await call(environments))[1].agents).not.toHaveProperty(id)
  expect(await call(save, fields)).toMatchObject([422, { field: 'agent' }])
  expect((await call(change, disable))[0]).toBe(200)
  expect((await call(change, install))[0]).toBe(200)
  expect(await config.getAgent(id)).toEqual({ id, image, state: 'active', default: false })
})

it.each(['no queue', 'Docker offline', 'store down'])('leaves no claim with %s', async cause => {
  const runtime = docker(cause === 'Docker offline' ? 'ping' : undefined)
  const { call, config, db } = await setup(cause === 'no queue' ? 'none' : runtime)
  await call(environments)
  if (cause === 'store down') db.pragma('query_only = ON')
  expect(await call(change, install)).toEqual([503, { error: 'unavailable' }])
  expect(await config.getAgent(id)).toBeUndefined()
  expect(runtime.builds).toEqual([])
})
