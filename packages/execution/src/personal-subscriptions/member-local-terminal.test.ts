import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { localMemberMatches, ownedLocalTerminal } from './member-local-terminal.js'
import { DockerNativeBoundary } from './docker-native-boundary.js'

const fake = vi.hoisted(() => ({ tty: vi.fn(), stat: vi.fn() }))
vi.mock('node:tty', async () => ({ ...(await vi.importActual('node:tty')), isatty: fake.tty }))
vi.mock('node:fs', async () => ({ ...(await vi.importActual('node:fs')), fstatSync: fake.stat }))
const member = { uid: 501, teamId: 't', userId: 'alice', accountId: 'a' }
const owner = { ...member, channelId: 'c', provider: 'claude-code', runId: 'r' } as const
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
  vi.spyOn(process, 'getuid').mockReturnValue(501)
  vi.spyOn(process, 'geteuid').mockReturnValue(501)
  fake.tty.mockReset().mockReturnValue(true)
  fake.stat.mockReset().mockReturnValue({
    isCharacterDevice: () => true,
    uid: 501n,
    mode: 0o600n,
    dev: 1n,
    ino: 2n,
    rdev: 3n,
  })
})
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  vi.restoreAllMocks()
})
it('binds the provisioned local UID to the exact linked team/member/account, not the request claims', () => {
  expect(localMemberMatches(member, owner)).toBe(true)
  expect(localMemberMatches(member, { ...owner, userId: 'bob' })).toBe(false)
  expect(localMemberMatches(member, { ...owner, accountId: 'b' })).toBe(false)
  expect(localMemberMatches(member, { ...owner, teamId: 'other' })).toBe(false)
  vi.spyOn(process, 'geteuid').mockReturnValue(0)
  expect(localMemberMatches(member, owner)).toBe(false)
})
it('rejects pipes, cross-owner/mixed terminal descriptors and world-accessible terminals', () => {
  expect(ownedLocalTerminal(member)).toBe(true)
  fake.tty.mockImplementation(fd => fd !== 2)
  expect(ownedLocalTerminal(member)).toBe(false)
  fake.tty.mockReturnValue(true)
  const valid = fake.stat()
  fake.stat.mockImplementation(fd => (fd === 1 ? { ...valid, ino: 99n } : valid))
  expect(ownedLocalTerminal(member)).toBe(false)
  fake.stat.mockReturnValue({ ...valid, uid: 502n })
  expect(ownedLocalTerminal(member)).toBe(false)
  fake.stat.mockReturnValue({ ...valid, mode: 0o620n })
  expect(ownedLocalTerminal(member)).toBe(false)
  fake.stat.mockReturnValue({ ...valid, mode: 0o666n })
  expect(ownedLocalTerminal(member)).toBe(false)
})
it('refuses an unprovisioned terminal, or another member, before contacting Docker', async () => {
  const config = {
    image: 'sha256:' + 'a'.repeat(64),
    binaries: { 'claude-code': '/usr/local/bin/claude' },
    egress: 'none',
  } as const
  const signal = new AbortController().signal
  const boundary = new DockerNativeBoundary(config)
  expect(await boundary.loginMemberClaude(owner, '/private/home', signal)).toBe(false)
  const dedicated = new DockerNativeBoundary({ ...config, localMember: member })
  expect(await dedicated.verify({ ...owner, userId: 'other' }, '/private/home', signal)).toBe(false)
  expect(
    await dedicated.loginMemberClaude({ ...owner, userId: 'other' }, '/private/home', signal),
  ).toBe(false)
})
