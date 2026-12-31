import { chmod, copyFile, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { spawnPrivateNativeProcess } from './private-child.js'
import { nativeCodexHost, nativeClaudeTerminal } from './native-provider-host.js'

it('does not inherit an ambient process credential, argv override or cwd', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ft-private-')))
  const previous = process.env['FOOTAG_AMBIENT_TOKEN']
  process.env['FOOTAG_AMBIENT_TOKEN'] = 'synthetic ambient'
  try {
    // Hosted setup-node may install a group-writable binary. Use an explicitly
    // private executable fixture instead of weakening the production file check.
    const binary = join(home, 'test-node')
    await copyFile(await realpath(process.execPath), binary)
    await chmod(binary, 0o700)
    await chmod(home, 0o700)
    const child = await spawnPrivateNativeProcess({
      binary,
      home,
      args: [
        '-e',
        'console.log(JSON.stringify({ cwd: process.cwd(), tokenPresent: !!process.env.ACCESS_TOKEN, ambientPresent: !!process.env.FOOTAG_AMBIENT_TOKEN }))',
      ],
      provider: 'codex',
      codexToken: 'synthetic plan secret',
      signal: new AbortController().signal,
    })
    child.close()
    const output: string[] = []
    for await (const line of child.lines) output.push(line)
    expect(await child.wait()).toBe(0)
    expect(output).toEqual([
      JSON.stringify({ cwd: home, tokenPresent: true, ambientPresent: false }),
    ])
    expect(output.join('')).not.toContain('synthetic plan secret')
    await child.terminate()
  } finally {
    if (previous === undefined) delete process.env['FOOTAG_AMBIENT_TOKEN']
    else process.env['FOOTAG_AMBIENT_TOKEN'] = previous
    await rm(home, { recursive: true, force: true })
  }
})

it('refuses group-writable native executable paths even in a private home', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ft-private-')))
  try {
    const binary = join(home, 'test-node')
    await copyFile(await realpath(process.execPath), binary)
    await chmod(binary, 0o720)
    await expect(
      spawnPrivateNativeProcess({
        binary,
        home,
        args: [],
        provider: 'codex',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('Private path permissions refused')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('refuses the native launcher before any process or login when isolation is unverified', async () => {
  let signIns = 0
  const host = nativeCodexHost(
    {
      binary: '/nonexistent',
      home: '/nonexistent',
      launch: spawnPrivateNativeProcess,
      verifyIsolation: async () => false,
    },
    async () => {
      signIns++
      return undefined
    },
    async () => undefined,
  )
  await expect(host.version(new AbortController().signal)).rejects.toThrow(
    'Private provider domain unavailable',
  )
  expect(signIns).toBe(0)
})

it('cannot label another member or another home as the native Claude login terminal', () => {
  const owner = {
    teamId: 't',
    userId: 'alice',
    accountId: 'a',
    channelId: 'c',
    provider: 'claude-code',
    runId: 'run',
  } as const
  const calls: string[] = []
  const domain = {
    owner,
    binary: '/nonexistent',
    home: '/own-home',
    launch: spawnPrivateNativeProcess,
    verifyIsolation: async () => true,
  }
  const login = {
    owner: { ...owner, userId: 'bob' },
    privateHome: '/own-home',
    authenticate: async () => {
      calls.push('auth')
      return true
    },
    status: async () => {
      calls.push('status')
      return {}
    },
    logout: async () => {
      calls.push('logout')
      return true
    },
    dispose: async () => {
      calls.push('dispose')
    },
  }
  expect(() => nativeClaudeTerminal(domain, login)).toThrow(
    'Private native terminal binding refused',
  )
  expect(() =>
    nativeClaudeTerminal(domain, { ...login, owner, privateHome: '/other-home' }),
  ).toThrow('Private native terminal binding refused')
  expect(calls).toEqual([])
})
