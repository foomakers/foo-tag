import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  createEgressProxy,
  DockerLifecycle,
  DockerPiSandboxProvider,
  type DockerRuntime,
  NodeDockerRuntime,
  type SandboxSnapshot,
  UnknownJobError,
} from '@learnn/execution'
import { FakeDockerRuntime, fakeProviderProxies } from '@learnn/execution/test-utils'
import { createLogger } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { runConversation } from '../sandbox-start.js'

const thread = { teamId: 'T1', channelId: 'C1', threadTs: '1.0' }
const logger = createLogger('silent')

/** Run docker exec locally, including the real startup handshake and egress socket. */
async function converse(setupScript: string, installPi = true) {
  const root = await mkdtemp(join(tmpdir(), 'pi-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const storage = openSqliteStorage()
  onTestFinished(() => storage.close())
  const threads = storage.ports.collaboration.threadSettings
  const denials = storage.ports.execution.egressDenials
  const network = { level: 'none' } as const
  const lease = await createEgressProxy({ socketRoot: root, logger, denials }).open(network)
  onTestFinished(() => lease.close())

  await symlink(process.execPath, join(root, 'node'))
  await symlink('/bin/sh', join(root, 'sh'))
  const docker = '#!/bin/sh\nshift 3\nexec /usr/bin/env -i HOME="$PATH" PATH="$PATH" "$@"'
  await writeFile(join(root, 'docker'), docker, { mode: 0o700 })
  if (installPi) {
    const pi = `#!/bin/sh\nread -r prompt\necho '{"type":"agent_settled","aborted":false}'`
    await writeFile(join(root, 'pi'), pi, { mode: 0o700 })
  }
  vi.stubEnv('PATH', root)
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const runtime = new FakeDockerRuntime()
  const local = new NodeDockerRuntime()
  const { containerPath, hostPath } = lease.socket
  const attach: DockerRuntime['attach'] = (id, command, ...options) => {
    const args = command.map(arg => arg.replace(containerPath, hostPath))
    return local.attach(id, args, ...options)
  }
  runtime.attach = attach
  const provider = new DockerPiSandboxProvider({
    ...fakeProviderProxies(),
    lifecycle: new DockerLifecycle(runtime),
    egressProxy: { open: async () => lease },
    resolveMount: async () => ({ commit: 'c', skills: [] }),
    prepareWorkspace: async () => join(root, 'workspace'),
    image: 'fixture',
  })
  const progress = { open: async () => 'p', update: async () => {} }
  const snapshot: SandboxSnapshot = {
    ...{ environmentId: 'e1', agent: 'pi', provider: 'anthropic', model: 'claude-x' },
    setupScript,
    variables: [],
    network,
  }
  await runConversation(
    { sandbox: { provider, logger, progress }, logger, threads },
    { thread, repo: 'o/r', prompt: 'go', snapshot },
  )
  expect(runtime.running).toEqual([])
  return { saved: await threads.getThreadSettings(thread), denials: await denials.rows(), provider }
}

it.each(['', '\necho setup-complete', ' | /usr/bin/sort > "$HOME/manifest"'])(
  'a blocked setup command prevents work and both locks with suffix %j',
  async suffix => {
    const { saved, denials, provider } = await converse(
      'echo job-started; /usr/bin/curl --fail http://blocked.invalid' + suffix,
    )
    expect(denials).toMatchObject([{ host: 'blocked.invalid', port: 80, reason: 'network-none' }])
    expect(saved).toEqual({})
    await expect(provider.result('fake-container-1')).rejects.toBeInstanceOf(UnknownJobError)
  },
)

it('allows an explicit fallback after a blocked pipeline', async () => {
  const { saved, denials } = await converse(
    '/usr/bin/curl -f http://blocked.invalid | /usr/bin/sort || true',
  )
  expect(denials).toMatchObject([{ host: 'blocked.invalid', reason: 'network-none' }])
  expect(saved).toMatchObject({ repoLocked: true, lockedAgent: 'pi' })
})

it('leaves both locks unset when setup succeeds but pi cannot spawn', async () => {
  const { saved } = await converse('true', false)
  expect(saved).toEqual({})
})

it('locks the thread and reads the first RPC record after pi starts', async () => {
  const { saved, provider } = await converse('echo setup')
  expect(saved).toEqual({ repo: 'o/r', repoLocked: true, environmentId: 'e1', lockedAgent: 'pi' })
  expect(await provider.result('fake-container-1')).toMatchObject({ status: 'completed' })
})
