import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openLocalCodexBrowser } from './member-local-browser.js'

// Vitest mock exception: test the fixed OS bindings without a member PTY, root-owned
// desktop files or a real browser. The synthetic child records unref() directly
// so the lifecycle assertion needs neither a GUI nor process-exit timing.
const fake = vi.hoisted(() => ({
  spawn: vi.fn(),
  terminal: vi.fn(),
  stat: vi.fn(),
  unref: vi.fn(),
}))
vi.mock('./member-local-terminal.js', () => ({ ownedLocalTerminal: fake.terminal }))
vi.mock('node:child_process', async () => ({
  ...(await vi.importActual('node:child_process')),
  spawn: fake.spawn,
}))
vi.mock('node:fs/promises', async () => ({
  ...(await vi.importActual('node:fs/promises')),
  lstat: fake.stat,
  realpath: async (path: string) => path,
}))
const member = { uid: 501, teamId: 't', userId: 'a', accountId: 'a' }
const signal = new AbortController().signal
const authorization = new URL(
  'https://auth.openai.com/api/accounts/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1234%2Fauth%2Fcallback',
)
beforeEach(() => {
  vi.stubEnv('DISPLAY', ':0')
  vi.stubEnv('WAYLAND_DISPLAY', '')
  vi.stubEnv('BROWSER', 'malicious')
  vi.stubEnv('OPENAI_API_KEY', 'synthetic-must-not-pass')
  fake.terminal.mockReset().mockReturnValue(true)
  fake.unref.mockClear()
  fake.stat
    .mockReset()
    .mockImplementation(async path =>
      path === '/usr/bin/xdg-open'
        ? { isFile: () => true, uid: 0, mode: 0o755 }
        : { isDirectory: () => true, uid: 501, mode: 0o700 },
    )
  fake.spawn.mockReset().mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { unref: fake.unref })
    queueMicrotask(() => child.emit('close', 0))
    return child
  })
})
afterEach(() => vi.unstubAllEnvs())
it('opens only the official local loopback authorization in the actual owned desktop, without ambient secrets', async () => {
  await expect(openLocalCodexBrowser(member, authorization, signal)).resolves.toBeUndefined()
  expect(fake.spawn).toHaveBeenCalledWith(
    '/usr/bin/xdg-open',
    [authorization.href],
    expect.objectContaining({ shell: false, stdio: 'ignore' }),
  )
  const env = fake.spawn.mock.calls[0]![2].env
  expect(env).not.toHaveProperty('BROWSER')
  expect(env).not.toHaveProperty('OPENAI_API_KEY')
  expect(env.DISPLAY).toBe(':0')
})
it('refuses remote redirects, foreign origin, remote display, non-owned terminal and unsafe executable', async () => {
  await expect(
    openLocalCodexBrowser(member, new URL('https://example.test'), signal),
  ).rejects.toThrow()
  const remote = new URL(authorization)
  remote.searchParams.set('redirect_uri', 'https://example.test/auth/callback')
  await expect(openLocalCodexBrowser(member, remote, signal)).rejects.toThrow()
  vi.stubEnv('DISPLAY', 'remote:0')
  await expect(openLocalCodexBrowser(member, authorization, signal)).rejects.toThrow()
  vi.stubEnv('DISPLAY', ':0')
  fake.terminal.mockReturnValue(false)
  await expect(openLocalCodexBrowser(member, authorization, signal)).rejects.toThrow()
  fake.terminal.mockReturnValue(true)
  fake.stat.mockImplementation(async path =>
    path === '/usr/bin/xdg-open'
      ? { isFile: () => true, uid: 501, mode: 0o755 }
      : { isDirectory: () => true, uid: 501, mode: 0o700 },
  )
  await expect(openLocalCodexBrowser(member, authorization, signal)).rejects.toThrow()
  expect(fake.spawn).not.toHaveBeenCalled()
})

it('does not launch a browser after cancellation', async () => {
  const abort = new AbortController()
  abort.abort()
  await expect(openLocalCodexBrowser(member, authorization, abort.signal)).rejects.toThrow()
  expect(fake.spawn).not.toHaveBeenCalled()
})

it('allows the member session to exit independently of the browser process', async () => {
  await openLocalCodexBrowser(member, authorization, signal)
  expect(fake.unref).toHaveBeenCalledOnce()
})
