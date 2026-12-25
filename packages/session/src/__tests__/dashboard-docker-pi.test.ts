import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { readDashboard } from '@learnn/collaboration'
import {
  createModelProxy,
  DockerLifecycle,
  DockerPiSandboxProvider,
  type RunModelProxy,
} from '@learnn/execution'
import { FakeDockerRuntime, fakeProviderProxies } from '@learnn/execution/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { createBudget } from '../budget/index.js'
import { SandboxSkillExecutor } from '../skills/dispatch.js'

const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const model = 'claude'
type ModelLease = Awaited<ReturnType<RunModelProxy['open']>>

/** A model call as the container makes it. */
const callModel = ({ socket, token }: ModelLease) =>
  new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      {
        socketPath: socket.hostPath,
        path: '/v1/messages',
        method: 'POST',
        headers: { 'x-api-key': token },
      },
      res => res.resume().on('end', () => resolve(res.statusCode)),
    )
    req.on('error', reject).end(JSON.stringify({ model, max_tokens: 5 }))
  })

it.each(['run', 'job'] as const)(
  'names the thread of a docker-pi run blocked by the %s limit (R1-F1)',
  async limit => {
    const { ports } = openSqliteStorage()
    const { inputs, consoleIdentity, orgRoles, identityLinks } = ports.collaboration
    for (const user of [ada, bob]) await consoleIdentity.recordUser(user)
    await orgRoles.seedOrgAdmins([ada.email])
    await orgRoles.claimSeed(ada)
    await identityLinks.link({ user: { teamId: 'T1', userId: 'U2' }, generation: 0, account: bob })
    const threadTs = `${Math.floor(Date.now() / 1000)}.000100`
    const thread = { teamId: 'T1', channelId: 'C1', threadTs }
    const input = { ...thread, eventId: 'E1', text: 'run refine', authorId: 'U2' }
    await inputs.register({ ...input, eventTs: threadTs })
    await inputs.lease(input)
    await inputs.consume(input)
    await inputs.complete(input)

    await ports.session.setTariff(model, { inputMicroPerToken: 1, outputMicroPerToken: 1 })
    await ports.session.setLimit(limit, 1)
    const proxy = createModelProxy({
      audit: ports.execution.modelAudit,
      budget: createBudget({ store: ports.session }),
      socketRoot: tmpdir(),
      model,
      provider: 'anthropic',
      apiKey: 'service-fixture',
      ttlMs: 10_000,
      transport: async (url, init) =>
        Response.json(
          new Request(url, init).url.endsWith('/count_tokens')
            ? { input_tokens: 5 }
            : { id: model, max_input_tokens: 5 },
        ),
    })
    const leases: ModelLease[] = []
    const runtime = new FakeDockerRuntime()
    const provider = new DockerPiSandboxProvider({
      lifecycle: new DockerLifecycle(runtime),
      resolveMount: async () => ({ commit: 'abc', skills: [] }),
      prepareWorkspace: async () => '/nonexistent/workspace',
      image: 'learnn/pi:1.4.0',
      connectorProxy: fakeProviderProxies().connectorProxy,
      modelProxy: {
        open: async () => {
          const lease = await proxy.open()
          leases.push(lease)
          return lease
        },
      },
    })
    const grants = { connectors: [], levels: [] }
    const invocation = { channelId: 'C1', repo: 'o/r', skill: 'refine', input: '', grants }
    const run = new SandboxSkillExecutor(provider).run(invocation, thread)
    onTestFinished(async () => {
      for (const pi of runtime.pis.values()) pi.settle()
      await run
    })
    await expect.poll(() => runtime.commands.size).toBe(1)
    expect(await callModel(leases[0]!)).toBe(403)

    const deps = {
      ports,
      channels: [{ channelId: 'C1', repo: 'o/r' }],
      sandboxOf: () => 'docker-pi' as const,
      providers: [],
      probes: [],
      now: Date.now,
    }
    for (const who of [ada, bob]) {
      const { work, alerts } = await readDashboard(deps, who.id)
      expect(work.threads).toMatchObject({ value: [{ threadTs, state: 'blocked' }] })
      expect(alerts).toEqual({
        available: true,
        value: [{ kind: 'blocked', limit, channelId: 'C1', threadTs }],
      })
    }
  },
)
