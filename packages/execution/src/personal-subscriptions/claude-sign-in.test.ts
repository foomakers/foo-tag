import { expect, it } from 'vitest'
import { claudeSubscriptionLogin, type PrivateClaudeTerminal } from './claude-sign-in.js'

function fixture(output: unknown, authenticated = true, expiresAt = 100) {
  const commands: string[][] = []
  const terminal: PrivateClaudeTerminal = {
    authenticate: async args => {
      commands.push([...args])
      return authenticated
    },
    status: async args => {
      commands.push([...args])
      return output
    },
    logout: async args => {
      commands.push([...args])
      return true
    },
    dispose: async () => {
      commands.push(['dispose'])
    },
  }
  return { commands, terminal, expiresAt }
}

it('uses its native private login and destroys the credential domain on disconnect', async () => {
  const { terminal, commands, expiresAt } = fixture({
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    email: 'fake@example.test',
  })
  const disconnected = new AbortController()
  const grant = await claudeSubscriptionLogin(terminal, expiresAt, disconnected.signal)
  expect(grant).toEqual({ expiresAt, disconnect: expect.any(Function) })
  expect(JSON.stringify(grant)).not.toContain('fake@example.test')
  await expect(grant?.disconnect()).resolves.toBe('logged-out')
  await expect(grant?.disconnect()).resolves.toBe('logged-out')
  expect(commands).toEqual([['auth', 'login'], ['auth', 'status'], ['auth', 'logout'], ['dispose']])
})

it.each(['api_key', 'third_party', 'oauth_token', 'none'])(
  'refuses %s authentication and cleans up',
  async authMethod => {
    const { terminal, commands, expiresAt } = fixture({
      loggedIn: true,
      authMethod,
      apiProvider: 'firstParty',
    })
    await expect(
      claudeSubscriptionLogin(terminal, expiresAt, new AbortController().signal),
    ).resolves.toBeUndefined()
    expect(commands).toEqual([
      ['auth', 'login'],
      ['auth', 'status'],
      ['auth', 'logout'],
      ['dispose'],
    ])
  },
)

it('does not claim cleanup succeeded when destruction fails', async () => {
  const { terminal } = fixture({
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
  })
  const grant = await claudeSubscriptionLogin(
    {
      ...terminal,
      dispose: async () => {
        throw new Error('secret fixture')
      },
    },
    100,
    new AbortController().signal,
  )
  await expect(grant?.disconnect()).resolves.toBe('cleanup-unconfirmed')
})

it('reports unconfirmed native logout when an authenticated session is refused', async () => {
  const { terminal, commands, expiresAt } = fixture({
    loggedIn: true,
    authMethod: 'api_key',
    apiProvider: 'firstParty',
  })
  await expect(
    claudeSubscriptionLogin(
      { ...terminal, logout: async () => false },
      expiresAt,
      new AbortController().signal,
    ),
  ).rejects.toThrow('Claude Code logout unconfirmed')
  expect(commands.at(-1)).toEqual(['dispose'])
})
