import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DockerNativeBoundary } from './docker-native-boundary.js'

const fake = vi.hoisted(() => ({ command: vi.fn(), uid: 501 }))
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  const { promisify } = await import('node:util')
  const execFile = Object.assign(vi.fn(), {
    [promisify.custom]: (_binary: string, args: string[]) => fake.command(args.slice(2)),
  })
  return { ...actual, execFile }
})
vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return {
    ...actual,
    realpath: async (path: string) => path,
    lstat: async (path: string, options?: { bigint?: boolean }) => {
      if (path === '/usr/bin/docker') return { isFile: () => true, uid: 0, mode: 0o755 }
      if (path.endsWith('provider-egress.sock'))
        return { isSocket: () => true, uid: fake.uid, mode: 0o600 }
      return options?.bigint
        ? { isDirectory: () => true, uid: BigInt(fake.uid), mode: 0o700n, dev: 1n, ino: 2n }
        : { isDirectory: () => true, uid: fake.uid, mode: 0o700 }
    },
  }
})
const image = 'sha256:' + 'a'.repeat(64)
const owner = {
  teamId: 't',
  userId: 'alice',
  accountId: 'a',
  channelId: 'c',
  provider: 'codex',
  runId: 'r',
} as const
const home = '/private/member-test'
const signal = () => new AbortController().signal
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const output = (stdout: string) => ({ stdout, stderr: '' })
beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
  vi.spyOn(process, 'getuid').mockReturnValue(501)
  vi.spyOn(process, 'getgid').mockReturnValue(1000)
  fake.uid = 501
  fake.command
    .mockReset()
    .mockImplementation(async (args: string[]) => output(args[0] === 'image' ? image : ''))
})
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  vi.restoreAllMocks()
})
function fixture(egress = false) {
  const opened = vi.fn(async () => async () => undefined)
  const boundary = new DockerNativeBoundary({
    image,
    binaries: { codex: '/usr/local/bin/node' },
    egress: egress ? 'unix-egress' : 'none',
    ...(egress && { openEgress: opened }),
  })
  return { boundary, opened }
}
function delayedImage() {
  const entered = Promise.withResolvers<void>(),
    done = Promise.withResolvers<ReturnType<typeof output>>()
  fake.command.mockImplementation(async (args: string[]) => {
    if (args[0] === 'image') {
      entered.resolve()
      return done.promise
    }
    return output('')
  })
  return { entered: entered.promise, release: () => done.resolve(output(image)) }
}
it('reserves the first owner before local verification awaits so stop cannot be overtaken', async () => {
  const f = fixture(true),
    delayed = delayedImage()
  const verifying = f.boundary.verify(owner, home, signal())
  await delayed.entered
  const stopped = f.boundary.stop(owner, home)
  delayed.release()
  expect(await verifying).toBe(false)
  expect(await stopped).toBe(true)
  expect(f.opened).not.toHaveBeenCalled()
  expect(await f.boundary.verify(owner, home, signal())).toBe(false)
})
it('cannot reopen a known home when its delayed verification returns after confirmed stop', async () => {
  const f = fixture(true)
  expect(await f.boundary.verify(owner, home, signal())).toBe(true)
  const delayed = delayedImage()
  const verifying = f.boundary.verify(owner, home, signal())
  await delayed.entered
  expect(await f.boundary.stop(owner, home)).toBe(true)
  delayed.release()
  expect(await verifying).toBe(false)
  expect(f.opened).toHaveBeenCalledTimes(1)
  expect(await f.boundary.verify(owner, home, signal())).toBe(false)
})
it('unknown-domain stop retains a conservative owner-bound seal rather than claiming cleanup', async () => {
  const f = fixture(true)
  expect(await f.boundary.stop(owner, home)).toBe(false)
  expect(await f.boundary.verify(owner, home, signal())).toBe(false)
  expect(await f.boundary.verify({ ...owner, userId: 'other' }, home, signal())).toBe(false)
  expect(f.opened).not.toHaveBeenCalled()
})

it('coalesces owner stop while egress initialization is pending and closes the late lease', async () => {
  const entered = Promise.withResolvers<void>(),
    late = Promise.withResolvers<() => Promise<void>>()
  const close = vi.fn(async () => undefined)
  const boundary = new DockerNativeBoundary({
    image,
    binaries: { codex: '/usr/local/bin/node' },
    egress: 'unix-egress',
    openEgress: async () => {
      entered.resolve()
      return late.promise
    },
  })
  const verifying = boundary.verify(owner, home, signal())
  await entered.promise
  expect(await boundary.stop({ ...owner, userId: 'wrong' }, home)).toBe(false)
  const stopped = boundary.stop(owner, home)
  expect(boundary.stop(owner, home)).toBe(stopped)
  expect(close).not.toHaveBeenCalled()
  late.resolve(close)
  expect(await verifying).toBe(false)
  expect(await stopped).toBe(true)
  expect(close).toHaveBeenCalledTimes(1)
  expect(await boundary.verify(owner, home, signal())).toBe(false)
})
it('failed teardown keeps the owner-bound seal and never reopens egress', async () => {
  const f = fixture(true)
  expect(await f.boundary.verify(owner, home, signal())).toBe(true)
  fake.command.mockImplementation(async (args: string[]) =>
    output(args[0] === 'image' ? image : 'residual-container'),
  )
  const stopped = f.boundary.stop(owner, home)
  expect(await stopped).toBe(false)
  expect(f.boundary.stop(owner, home)).toBe(stopped)
  expect(await f.boundary.verify(owner, home, signal())).toBe(false)
  expect(await f.boundary.verify({ ...owner, userId: 'different' }, home, signal())).toBe(false)
  expect(f.opened).toHaveBeenCalledTimes(1)
})
