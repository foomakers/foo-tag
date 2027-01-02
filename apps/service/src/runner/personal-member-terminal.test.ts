import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { memberTerminalIdentity } from './personal-member-terminal.js'

const owner = {
  teamId: 'T01',
  userId: 'U01',
  accountId: 'account',
  channelId: 'C01',
  provider: 'claude-code',
  runId: 'run',
} as const
const members = [
  { uid: 1002, teamId: 'T01', userId: 'U01', accountId: 'account' },
  { uid: 1003, teamId: 'T01', userId: 'U02', accountId: 'other' },
]

it('selects a terminal UID only for the exact linked member and provider', () => {
  const select = memberTerminalIdentity(members)
  expect(select(owner)).toBe(1002)
  expect(select({ ...owner, accountId: 'new-link' })).toBeUndefined()
  expect(select({ ...owner, userId: 'U02' })).toBeUndefined()
  expect(select({ ...owner, teamId: 'T02' })).toBeUndefined()
  expect(select({ ...owner, provider: 'codex' })).toBeUndefined()
  expect(() => memberTerminalIdentity([...members, { ...members[1]!, uid: 1002 }])).toThrow()
  expect(() => memberTerminalIdentity([...members, { ...members[1]!, uid: 2002 }])).toThrow()
  expect(() => memberTerminalIdentity([{ ...members[0]!, uid: process.getuid!() }])).toThrow()
})

it.skipIf(process.platform !== 'linux')('accepts an SSH PTY only for the exact run', () => {
  const probe = fileURLToPath(new URL('./personal-terminal.test.py', import.meta.url))
  execFileSync('/usr/bin/python3', ['-I', probe], { timeout: 4000 })
})
