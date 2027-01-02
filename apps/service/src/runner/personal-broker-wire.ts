import { createConnection, type Socket, type Server } from 'node:net'
import { lstat, realpath, readFile, readlink } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { decodePersonalRequest, type PersonalRequest } from './personal-request.js'
import {
  personalCleanupUnconfirmed,
  type PersonalExecutionPort,
  type PersonalControllerPort,
  type PersonalStopTarget,
} from './personal-execute.js'
import type { PersonalBrokerAuthority } from './personal-broker-authority.js'

const maxFrame = 128 * 1024
const refused = 'Personal subscription unavailable. No paid fallback.'
type RecordValue = Record<string, unknown>
const record = (value: unknown): value is RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const exact = (value: RecordValue, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k))
function stopTarget(value: unknown): PersonalStopTarget {
  if (
    !record(value) ||
    !exact(value, ['teamId', 'channelId', 'threadTs', 'runId']) ||
    ![value['teamId'], value['channelId'], value['threadTs'], value['runId']].every(
      x => typeof x === 'string' && x.length > 0 && x.length <= 256,
    )
  )
    throw Error('Broker stop refused')
  return value as unknown as PersonalStopTarget
}
/** Bounded JSON lines. The private socket never carries login output, tokens, or arbitrary commands. */
async function* frames(socket: Socket): AsyncGenerator<RecordValue> {
  let buffer = Buffer.alloc(0)
  for await (const chunk of socket) {
    buffer = Buffer.concat([buffer, Buffer.from(chunk)])
    let index = buffer.indexOf(10)
    while (index >= 0) {
      if (index > maxFrame) throw Error('Broker frame refused')
      const line = buffer.subarray(0, index).toString('utf8')
      buffer = buffer.subarray(index + 1)
      const value = JSON.parse(line)
      if (!record(value)) throw Error('Broker frame refused')
      yield value
      index = buffer.indexOf(10)
    }
    if (buffer.length > maxFrame) throw Error('Broker frame refused')
  }
}
function send(socket: Socket, value: RecordValue) {
  const bytes = Buffer.from(JSON.stringify(value) + '\n')
  if (bytes.length > maxFrame || socket.destroyed) throw Error('Broker transport unavailable')
  socket.write(bytes)
}
async function nextBounded(iterator: AsyncIterator<RecordValue>, socket: Socket) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      iterator.next(),
      new Promise<IteratorResult<RecordValue>>(resolve => {
        timer = setTimeout(() => {
          socket.destroy()
          resolve({ done: true, value: undefined })
        }, 5000).unref()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
function checks(socket: Socket, iterator: AsyncIterator<RecordValue>) {
  let pending: Promise<boolean> | undefined
  return () => {
    pending ??= (async () => {
      try {
        const id = randomUUID()
        send(socket, { type: 'check', id })
        const next = await nextBounded(iterator, socket)
        return (
          !next.done &&
          exact(next.value, ['type', 'id', 'approved']) &&
          next.value['type'] === 'check-result' &&
          next.value['id'] === id &&
          next.value['approved'] === true
        )
      } catch {
        return false
      }
    })().finally(() => {
      pending = undefined
    })
    return pending
  }
}
async function handleRun(
  { socket, iterator }: { socket: Socket; iterator: AsyncIterator<RecordValue> },
  authority: PersonalBrokerAuthority,
  runner: PersonalExecutionPort,
  value: unknown,
) {
  const request = decodePersonalRequest(value)
  const release = authority.register(request, checks(socket, iterator))
  if (!release) return send(socket, { type: 'result', text: refused })
  try {
    const text = await runner.execute(request)
    send(socket, { type: 'result', text })
  } finally {
    release()
  }
}
async function serve(
  socket: Socket,
  authority: PersonalBrokerAuthority,
  runner: PersonalExecutionPort,
) {
  const iterator = frames(socket)[Symbol.asyncIterator]()
  try {
    const first = await nextBounded(iterator, socket)
    if (first.done) return
    const value = first.value
    if (value['type'] === 'run' && exact(value, ['type', 'request']))
      await handleRun({ socket, iterator }, authority, runner, value['request'])
    else if (value['type'] === 'stop' && exact(value, ['type', 'target'])) {
      await runner.stop(stopTarget(value['target']))
      send(socket, { type: 'stopped' })
    } else throw Error('Broker command refused')
  } catch {
    if (!socket.destroyed) send(socket, { type: 'result', text: refused })
  } finally {
    socket.end()
  }
}
/** Must be bound by systemd to a root-owned 0600 Unix socket; no TCP listener or member access. */
export function servePersonalBroker(
  server: Server,
  authority: PersonalBrokerAuthority,
  runner: PersonalExecutionPort,
  options: { uid?: number; inherited?: { path: string; fd: number } } = {},
) {
  server.on('connection', socket => {
    socket.on('error', () => socket.destroy())
    void brokerSocketPath(server, socket, options.inherited)
      .then(path => protectedSocket(path, options.uid ?? 0))
      .then(() => serve(socket, authority, runner))
      .catch(() => socket.destroy())
  })
}
async function brokerSocketPath(
  server: Server,
  socket: Socket,
  inherited?: { path: string; fd: number },
) {
  const address = server.address()
  if (typeof address === 'string') return address
  // Node reports null for a systemd/inherited Unix fd. Prove the exact kernel socket inode/path.
  if (address !== null || !inherited || socket.remoteAddress || process.platform !== 'linux')
    throw Error('Broker socket refused')
  const descriptor = await readlink('/proc/self/fd/' + inherited.fd)
  const match = /^socket:\[(\d+)\]$/.exec(descriptor)
  if (!match) throw Error('Broker socket refused')
  const sockets = (await readFile('/proc/net/unix', 'utf8')).split('\n')
  if (
    !sockets.some(line => {
      const fields = line.trim().split(/\s+/)
      return fields[6] === match[1] && fields.slice(7).join(' ') === inherited.path
    })
  )
    throw Error('Broker socket refused')
  return inherited.path
}
async function protectedAncestry(path: string, uid: number) {
  // A safe immediate parent is insufficient: any writable ancestor could replace it.
  if (!isAbsolute(path) || (await realpath(path)) !== path) throw Error('Broker socket refused')
  let current = path
  while (true) {
    const stat = await lstat(current)
    if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid) || stat.mode & 0o022)
      throw Error('Broker socket refused')
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}
async function protectedSocket(path: string, uid: number) {
  const parent = dirname(path)
  await protectedAncestry(parent, uid)
  const p = await lstat(parent)
  const s = await lstat(path)
  if (p.uid !== uid || !s.isSocket() || s.uid !== uid || s.mode & 0o077)
    throw Error('Broker socket refused')
}
async function connectBroker(path: string, uid: number) {
  await protectedSocket(path, uid)
  const socket = createConnection({ path })
  socket.on('error', () => socket.destroy())
  await once(socket, 'connect')
  return socket
}
async function receiveRun(
  socket: Socket,
  request: PersonalRequest,
  admit: (request: PersonalRequest) => Promise<boolean>,
) {
  send(socket, { type: 'run', request })
  for await (const frame of frames(socket)) {
    if (
      frame['type'] === 'check' &&
      exact(frame, ['type', 'id']) &&
      typeof frame['id'] === 'string'
    ) {
      const approved = await admit(request).catch(() => false)
      send(socket, { type: 'check-result', id: frame['id'], approved })
    } else if (
      frame['type'] === 'result' &&
      exact(frame, ['type', 'text']) &&
      typeof frame['text'] === 'string' &&
      frame['text'].length <= 12_500
    )
      return frame['text']
    else throw Error('Broker result refused')
  }
  throw Error('Broker disconnected before result')
}
interface Reservation {
  readonly request: PersonalRequest
  cancelled: boolean
  sent: boolean
  result?: Promise<string>
}
function sameThread(req: PersonalRequest, target: PersonalStopTarget) {
  return (
    req.teamId === target.teamId &&
    req.personal.channelId === target.channelId &&
    req.threadTs === target.threadTs &&
    (!target.runId || target.runId === req.id)
  )
}
async function runReserved(
  path: string,
  uid: number,
  entry: Reservation,
  admit: (request: PersonalRequest) => Promise<boolean>,
) {
  const guarded = async (request: PersonalRequest) =>
    !entry.cancelled && (await admit(request).catch(() => false)) && !entry.cancelled
  if (!(await guarded(entry.request))) return refused
  const socket = await connectBroker(path, uid)
  try {
    if (entry.cancelled) return refused
    entry.sent = true
    return await receiveRun(socket, entry.request, guarded)
  } finally {
    socket.destroy()
  }
}
async function stopReserved(path: string, uid: number, entry: Reservation) {
  if (!entry.sent) return // cancelled before send; guarded checks cannot authorize later
  const {
    id,
    teamId,
    threadTs,
    personal: { channelId },
  } = entry.request
  const socket = await connectBroker(path, uid)
  try {
    send(socket, { type: 'stop', target: { runId: id, teamId, threadTs, channelId } })
    const result = await nextBounded(frames(socket)[Symbol.asyncIterator](), socket)
    if (result.done || result.value['type'] !== 'stopped') throw Error('Broker stop unconfirmed')
  } finally {
    socket.destroy()
  }
  // A stop may reach the broker before its run frame. The exact root admission is
  // already sealed. Wait for the original run's cleanup acknowledgement as well.
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      entry.result,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('Broker stop unconfirmed')), 10_000).unref()
      }),
    ])
    if (result === undefined || result === personalCleanupUnconfirmed)
      throw Error('Broker stop unconfirmed')
  } finally {
    clearTimeout(timer)
  }
}
function stopKey(target: PersonalStopTarget) {
  return JSON.stringify([target.teamId, target.channelId, target.threadTs, target.runId ?? ''])
}
/** Root runner only. Reserve synchronously before publishing running state. */
export function personalBrokerClient(
  path: string,
  uid: number,
  admit: (request: PersonalRequest) => Promise<boolean>,
): PersonalControllerPort {
  const reservations = new Map<string, Reservation>()
  const uncertain = new Map<string, PersonalRequest>()
  const stopping = new Map<string, Reservation[]>()
  function reserve(request: PersonalRequest) {
    if (uncertain.has(request.id)) throw Error('Broker cleanup unconfirmed')
    if (!reservations.has(request.id))
      reservations.set(request.id, { request, cancelled: false, sent: false })
  }
  return {
    reserve,
    execute(request) {
      reserve(request)
      const entry = reservations.get(request.id)!
      if (JSON.stringify(entry.request) !== JSON.stringify(request))
        throw Error('Broker reservation mismatch')
      entry.result ??= runReserved(path, uid, entry, admit)
        .then(text => {
          if (text === personalCleanupUnconfirmed) uncertain.set(request.id, request)
          return text
        })
        .catch(error => {
          if (entry.sent) uncertain.set(request.id, request)
          throw error
        })
        .finally(() => reservations.delete(request.id))
      return entry.result
    },
    async stop(target) {
      if ([...uncertain.values()].some(request => sameThread(request, target)))
        throw Error('Broker stop unconfirmed')
      const key = stopKey(target)
      const entries =
        stopping.get(key) ??
        [...reservations.values()].filter(entry => sameThread(entry.request, target))
      stopping.set(key, entries)
      for (const entry of entries) entry.cancelled = true
      await Promise.all(entries.map(entry => stopReserved(path, uid, entry)))
      if ([...uncertain.values()].some(request => sameThread(request, target)))
        throw Error('Broker stop unconfirmed')
      stopping.delete(key)
    },
  }
}
