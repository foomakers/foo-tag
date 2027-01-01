import { createServer, createConnection } from 'node:net'
import { once } from 'node:events'
import { mkdtemp, mkdir, chmod, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { PersonalBrokerAuthority } from './personal-broker-authority.js'
import { personalBrokerClient, servePersonalBroker } from './personal-broker-wire.js'
import { scopeOf, type PersonalRequest } from './personal-request.js'
import { verifiedPersonalMember } from '@learnn/collaboration'
const request: PersonalRequest = {
  id: 'run',
  teamId: 't',
  threadTs: 'thread',
  personal: {
    channelId: 'c',
    userId: 'a',
    accountId: 'a-account',
    generation: 7,
    grantEpoch: 'initial',
    threadEpoch: 'initial',
    provider: 'codex',
    repo: 'org/repo',
    prompt: 'hello',
    until: Date.now() + 60_000,
  },
}
it('uses a private Unix socket and exact original scoped authority; rejects unknown commands and another member', async () => {
  const root = await realpath(await mkdtemp(join(homedir(), '.ft-wire-'))),
    path = join(root, 'sock'),
    server = createServer(),
    authority = new PersonalBrokerAuthority(),
    stop = vi.fn(async () => {})
  try {
    const execute = vi.fn(async (req: PersonalRequest) => {
      expect(await authority.admit(req)).toBe(true)
      expect(await authority.admit({ ...req, personal: { ...req.personal, userId: 'bob' } })).toBe(
        false,
      )
      expect(await verifiedPersonalMember(authority.stores, scopeOf(req))).toBe(7)
      return 'safe answer'
    })
    servePersonalBroker(server, authority, { execute, stop }, { uid: process.getuid()! })
    server.listen(path)
    await once(server, 'listening')
    await chmod(path, 0o600)
    const admit = vi.fn(async (req: PersonalRequest) => {
      expect(req).toEqual(request)
      return true
    })
    const client = personalBrokerClient(path, process.getuid()!, admit)
    expect(await client.execute(request)).toBe('safe answer')
    expect(admit.mock.calls.length).toBeGreaterThan(1)
    expect(await authority.admit(request)).toBe(false)
    await client.stop({ teamId: 't', channelId: 'c', threadTs: 'thread' })
    expect(stop).not.toHaveBeenCalled()
    const sock = createConnection(path)
    await once(sock, 'connect')
    sock.write(JSON.stringify({ type: 'exec', command: 'id' }) + '\n')
    const result = await once(sock, 'data')
    expect(String(result[0])).toContain('unavailable')
    sock.destroy()
    expect(execute).toHaveBeenCalledOnce()
    await chmod(path, 0o666)
    await expect(client.execute(request)).rejects.toThrow('Broker socket refused')
  } finally {
    server.close()
    await rm(root, { recursive: true, force: true })
  }
})
it('does not expose accepted protocol over a TCP socket', async () => {
  const server = createServer(),
    run = vi.fn(async () => 'forbidden')
  try {
    servePersonalBroker(
      server,
      new PersonalBrokerAuthority(),
      { execute: run, stop: async () => {} },
      { uid: process.getuid()! },
    )
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('test')
    const socket = createConnection(address.port, '127.0.0.1')
    socket.on('error', () => {})
    await once(socket, 'close')
    expect(run).not.toHaveBeenCalled()
  } finally {
    server.close()
  }
})

it('refuses a root-owned socket and private parent beneath a writable ancestor', async () => {
  const root = await realpath(await mkdtemp(join(homedir(), '.ft-wire-')))
  const ancestor = join(root, 'writable')
  const parent = join(ancestor, 'private')
  const path = join(parent, 'sock')
  const server = createServer()
  const run = vi.fn(async () => 'forbidden')
  try {
    await mkdir(ancestor, { mode: 0o700 })
    await chmod(ancestor, 0o777)
    await mkdir(parent, { mode: 0o700 })
    servePersonalBroker(
      server,
      new PersonalBrokerAuthority(),
      { execute: run, stop: async () => {} },
      { uid: process.getuid()! },
    )
    server.listen(path)
    await once(server, 'listening')
    await chmod(path, 0o600)
    const client = personalBrokerClient(path, process.getuid()!, async () => true)
    await expect(client.execute(request)).rejects.toThrow('Broker socket refused')
    expect(run).not.toHaveBeenCalled()
  } finally {
    server.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('seals the exact controller reservation before running-state publication and never sends after a stop', async () => {
  // No socket exists; a cancelled reservation never attempts connection.
  const client = personalBrokerClient('/nonexistent/socket', process.getuid()!, async () => true)
  client.reserve(request)
  await client.stop({
    teamId: request.teamId,
    channelId: request.personal.channelId,
    threadTs: request.threadTs,
    runId: request.id,
  })
  await expect(client.execute(request)).resolves.toContain('unavailable')
  // A stale stop for the previous run cannot cancel a new request in that same thread.
  const second = { ...request, id: 'other' }
  client.reserve(second)
  await client.stop({
    teamId: request.teamId,
    channelId: request.personal.channelId,
    threadTs: request.threadTs,
    runId: request.id,
  })
  await expect(client.execute(second)).rejects.toThrow()
})

it('propagates an uncertain native stop without acknowledging or later clearing the exact reservation', async () => {
  const dir = await realpath(await mkdtemp(join(homedir(), '.ft-wire-')))
  const path = join(dir, 'sock'),
    server = createServer()
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  const auth = new PersonalBrokerAuthority()
  const stop = vi.fn(async () => {
    throw Error('cleanup unconfirmed')
  })
  try {
    servePersonalBroker(
      server,
      auth,
      {
        execute: async req => {
          expect(await auth.admit(req)).toBe(true)
          entered.resolve()
          await release.promise
          return 'Personal session/workspace cleanup could not be confirmed. This channel is paused; do not retry until reviewed.'
        },
        stop,
      },
      { uid: process.getuid()! },
    )
    server.listen(path)
    await once(server, 'listening')
    await chmod(path, 0o600)
    const client = personalBrokerClient(path, process.getuid()!, async () => true)
    const result = client.execute(request)
    await entered.promise
    const target = {
      teamId: request.teamId,
      channelId: request.personal.channelId,
      threadTs: request.threadTs,
      runId: request.id,
    }
    await expect(client.stop(target)).rejects.toThrow('Broker stop unconfirmed')
    expect(stop).toHaveBeenCalledWith(target)
    release.resolve()
    await expect(result).resolves.toContain('cleanup could not be confirmed')
    await expect(client.stop(target)).rejects.toThrow('Broker stop unconfirmed')
  } finally {
    release.resolve()
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('stops the actual executeRequest during deferred running-state recording without opening IPC', async () => {
  const { executeRequest } = await import('./execute.js')
  type Deps = import('./execute.js').ExecuteDeps
  const recording = Promise.withResolvers<void>(),
    finishRecord = Promise.withResolvers<void>()
  const output: string[] = []
  const client = personalBrokerClient('/nonexistent/socket', process.getuid()!, async () => true)
  const deps = {
    personal: client,
    runs: {
      putThreadRun: async () => {
        recording.resolve()
        await finishRecord.promise
      },
      endThreadRun: async () => {},
    },
    publisher: {
      publishInThread: async (reply: { text: string }) => {
        output.push(reply.text)
      },
    },
  } as unknown as Deps
  const run = executeRequest(deps, request)
  await recording.promise
  await client.stop({
    teamId: request.teamId,
    channelId: request.personal.channelId,
    threadTs: request.threadTs,
  })
  finishRecord.resolve()
  await run
  expect(output).toEqual(['Personal subscription unavailable. No paid fallback.'])
})
