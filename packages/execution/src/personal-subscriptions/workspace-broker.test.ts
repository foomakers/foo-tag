import { expect, it } from 'vitest'
import { PersonalWorkspaceBroker, type PersonalRunOwner } from './workspace-broker.js'

const owner: PersonalRunOwner = {
  teamId: 'team',
  userId: 'alice',
  accountId: 'account-alice',
  channelId: 'channel',
  provider: 'claude-code',
  runId: 'run',
}
function fixture(replies: unknown[]) {
  const writes: unknown[] = []
  const stdio = {
    write: (line: string) => writes.push(JSON.parse(line)),
    lines: (async function* () {
      for (const reply of replies) yield JSON.stringify(reply)
    })(),
    close: () => undefined,
  }
  return { stdio, writes }
}

it('refuses cross-owner, provider, run, and configuration injection before writing a command', async () => {
  const { stdio, writes } = fixture([{ id: 1, exitCode: 0, stdout: 'workspace only', stderr: '' }])
  const signal = new AbortController()
  const broker = new PersonalWorkspaceBroker(owner, stdio, signal.signal)
  for (const bad of [
    { ...owner, userId: 'bob' },
    { ...owner, runId: 'other' },
    { ...owner, provider: 'codex' } as const,
  ]) {
    await expect(broker.execute(bad, { argv: ['echo', 'private'] })).resolves.toBeUndefined()
  }
  for (const input of [
    { argv: ['echo'], env: { ACCESS_TOKEN: 'synthetic' } },
    { argv: ['echo'], cwd: '/provider' },
    { argv: 'echo' },
    { argv: ['echo', '\0'] },
  ]) {
    await expect(broker.execute(owner, input)).resolves.toBeUndefined()
  }
  expect(writes).toEqual([])
  await expect(broker.execute(owner, { argv: ['echo', 'fixture'] })).resolves.toEqual({
    exitCode: 0,
    stdout: 'workspace only',
    stderr: '',
  })
  expect(writes).toEqual([{ id: 1, argv: ['echo', 'fixture'] }])
  signal.abort()
  await expect(broker.execute(owner, { argv: ['echo', 'late'] })).resolves.toBeUndefined()
  expect(writes).toHaveLength(1)
})

it('permanently refuses a broker transport after an unmatched command reply', async () => {
  const { stdio, writes } = fixture([{ id: 99, exitCode: 0, stdout: 'other run', stderr: '' }])
  const broker = new PersonalWorkspaceBroker(owner, stdio, new AbortController().signal)
  await expect(broker.execute(owner, { argv: ['echo', 'fixture'] })).resolves.toBeUndefined()
  await expect(broker.execute(owner, { argv: ['echo', 'second'] })).resolves.toBeUndefined()
  expect(writes).toHaveLength(1)
  expect(broker.integrityConfirmed).toBe(false)
})
