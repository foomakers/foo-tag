import type { ConfigStore } from '@learnn/shared'
import { InMemorySecrets } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { connectChat, type ConnectChatDeps, type ChatTokenVerdict } from './connect-slack.js'

const TOKEN = 'xoxb-sentinel-bot'
const SECRET = 'sentinel-signing'
const tokens = { botToken: TOKEN, signingSecret: SECRET }
const accepted: ChatTokenVerdict = {
  status: 'accepted',
  botUserId: 'UBOT',
  botName: 'footag',
  scopesVerified: true,
}

function setup({
  verdict = accepted,
  config = {},
}: { verdict?: ChatTokenVerdict; config?: Partial<ConfigStore> } = {}) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const secrets = new InMemorySecrets()
  const lines: unknown[][] = []
  const checked: string[] = []
  const deps: ConnectChatDeps = {
    config: { ...ports.config, ...config },
    secrets,
    checkToken: async token => (checked.push(token), verdict),
    isSigningSecret: value => value.startsWith('sentinel-signing'),
    logger: { info: (...line: unknown[]) => void lines.push(line) },
  }
  const workspace = () => ports.config.getWorkspace('slack')
  return { deps, secrets, lines, checked, workspace }
}

describe('connecting Slack (AC3)', () => {
  it('stores accepted tokens as secrets and saves only their references with the bot', async () => {
    const { deps, secrets, checked, workspace } = setup()
    expect(await connectChat(deps, 'g-1', tokens)).toEqual({
      status: 'saved',
      botName: 'footag',
      scopesVerified: true,
    })
    expect(checked).toEqual([TOKEN])
    const saved = await workspace()
    expect(saved).toEqual({
      client: 'slack',
      botUserId: 'UBOT',
      botName: 'footag',
      access: { botTokenRef: 'slack/bot-token:1', signingSecretRef: 'slack/signing-secret:1' },
    })
    expect(await secrets.get(saved?.access?.botTokenRef ?? '')).toBe(TOKEN)
    expect(await secrets.get(saved?.access?.signingSecretRef ?? '')).toBe(SECRET)
  })

  it('trims what was pasted', async () => {
    const { deps, secrets, checked } = setup()
    await connectChat(deps, 'g-1', { botToken: ` ${TOKEN}\n`, signingSecret: `${SECRET} ` })
    expect(checked).toEqual([TOKEN])
    expect(await secrets.get('slack/signing-secret:1')).toBe(SECRET)
  })

  it('replaces both, with the new bot', async () => {
    const { deps, workspace } = setup()
    await connectChat(deps, 'g-1', tokens)
    const other = { ...deps, checkToken: async () => ({ ...accepted, botUserId: 'UTWO' }) }
    await connectChat(other, 'g-1', { ...tokens, botToken: 'xoxb-sentinel-two' })
    expect(await workspace()).toMatchObject({
      botUserId: 'UTWO',
      access: { botTokenRef: 'slack/bot-token:2', signingSecretRef: 'slack/signing-secret:2' },
    })
  })

  it('says when Slack did not list the scopes', async () => {
    const { deps } = setup({ verdict: { ...accepted, scopesVerified: false } })
    expect(await connectChat(deps, 'g-1', tokens)).toMatchObject({ scopesVerified: false })
  })
})

describe('a refused or failed connection saves nothing (AC3)', () => {
  it.each([
    [{ status: 'refused' }, { status: 'token-refused' }],
    [{ status: 'unreachable' }, { status: 'slack-unreachable' }],
    [
      { status: 'missing-scope', scopes: ['files:write'] },
      { status: 'missing-scope', scopes: ['files:write'] },
    ],
  ] as const)('%j', async (verdict, outcome) => {
    const { deps, secrets, lines, workspace } = setup()
    await connectChat(deps, 'g-1', tokens)
    const before = await workspace()
    const names = [...secrets.names]
    const refusing = { ...deps, checkToken: async () => verdict as ChatTokenVerdict }
    expect(await connectChat(refusing, 'g-1', tokens)).toEqual(outcome)
    expect(await workspace()).toEqual(before)
    expect([secrets.names, lines]).toEqual([names, [expect.anything()]])
  })

  it.each([
    [{ ...tokens, signingSecret: 'not-one' }, 'signingSecret'],
    [{ signingSecret: SECRET }, 'botToken'],
    [{ ...tokens, botToken: 'xoxb with a blank' }, 'botToken'],
    [{ ...tokens, actor: 'g-9' }, 'change'],
    [undefined, 'change'],
  ])('answers an invalid request %# without asking Slack', async (request, field) => {
    const { deps, secrets, checked, workspace } = setup()
    expect(await connectChat(deps, 'g-1', request)).toEqual({ status: 'invalid', field })
    expect([checked, secrets.names, await workspace()]).toEqual([[], [], undefined])
  })

  it('throws when the secrets service fails, keeping the previous connection', async () => {
    const { deps, secrets, workspace } = setup()
    await connectChat(deps, 'g-1', tokens)
    const before = await workspace()
    secrets.failing = true
    await expect(connectChat(deps, 'g-1', tokens)).rejects.toThrow('secrets unavailable')
    expect(await workspace()).toEqual(before)
  })

  it('throws when the store fails', async () => {
    const putWorkspace = async () => {
      throw new Error('store down')
    }
    const { deps, lines, workspace } = setup({ config: { putWorkspace } })
    await expect(connectChat(deps, 'g-1', tokens)).rejects.toThrow('store down')
    expect([await workspace(), lines]).toEqual([undefined, []])
  })
})

it('logs one line per change: actor, target and field names, never a value', async () => {
  const { deps, lines } = setup()
  await connectChat(deps, 'g-1', tokens)
  expect(lines).toEqual([
    [
      { actor: 'g-1', target: 'slack', fields: ['botToken', 'signingSecret'] },
      'console setting saved',
    ],
  ])
  expect(JSON.stringify(lines)).not.toContain('sentinel')
})
