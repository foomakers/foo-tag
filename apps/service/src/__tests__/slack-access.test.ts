import { InMemorySecrets, makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { currentSlack, withSlack } from '../slack-access.js'

const withoutClient = { ...makeTestConfig(), slack: undefined }
const environment = {
  ...withoutClient,
  slack: {
    botToken: 'xoxb-env',
    appToken: 'xapp-env',
    signingSecret: 'env-signing',
    botUserId: 'UENV',
    botName: 'env',
  },
}

/** The connection as the console saves it; `save` again replaces it. */
function setup(config = withoutClient as typeof environment | typeof withoutClient) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const secrets = new InMemorySecrets()
  const clock = { now: 0 }
  const save = async (label: string) =>
    ports.config.putWorkspace({
      client: 'slack',
      botUserId: `U${label.toUpperCase()}`,
      botName: label,
      access: {
        botTokenRef: await secrets.put('slack/bot-token', `xoxb-${label}`),
        signingSecretRef: await secrets.put('slack/signing-secret', `${label}-signing`),
      },
    })
  const reader = (secret: 'botToken' | 'signingSecret', from: InMemorySecrets | undefined) =>
    currentSlack({ store: ports.config, config, secrets: from, secret, now: () => clock.now })
  return { ports, secrets, clock, save, reader }
}

describe('Slack connection in force (#174)', () => {
  it('is none on a new installation, then the one the console saved', async () => {
    const { secrets, save, reader } = setup()
    const token = reader('botToken', secrets)
    expect(await token()).toBeUndefined()
    await save('new')
    expect(await token()).toEqual({ botUserId: 'UNEW', botName: 'new', value: 'xoxb-new' })
    expect((await reader('signingSecret', secrets)())?.value).toBe('new-signing')
  })

  it('is the environment one until the console saves another', async () => {
    const { secrets, save, reader } = setup(environment)
    expect(await reader('botToken', secrets)()).toEqual({
      botUserId: 'UENV',
      botName: 'env',
      value: 'xoxb-env',
    })
    await save('new')
    expect((await reader('botToken', secrets)())?.value).toBe('xoxb-new')
  })

  it('stays the environment one on a host that shares the store but not the secrets', async () => {
    const { save, reader } = setup(environment)
    await save('new')
    expect(await reader('botToken', undefined)()).toMatchObject({ botUserId: 'UENV' })
  })

  it('never falls back to the environment when a saved secret cannot be found', async () => {
    const { save, reader } = setup(environment)
    await save('new')
    expect(await reader('signingSecret', new InMemorySecrets())()).toBeUndefined()
  })

  it('takes a replacement within 60 seconds', async () => {
    const { secrets, clock, save, reader } = setup()
    const token = reader('botToken', secrets)
    await save('one')
    await token()
    await save('two')
    clock.now = 59_999
    expect((await token())?.value).toBe('xoxb-one')
    clock.now = 60_000
    expect(await token()).toEqual({ botUserId: 'UTWO', botName: 'two', value: 'xoxb-two' })
  })

  it('asks again after a failure', async () => {
    const { secrets, save, reader } = setup()
    const token = reader('botToken', secrets)
    await save('new')
    secrets.failing = true
    await expect(token()).rejects.toThrow('secrets unavailable')
    secrets.failing = false
    expect((await token())?.value).toBe('xoxb-new')
  })
})

it('gives the core the connection in force and its bot identity', () => {
  const access = { botUserId: 'UNEW', botName: 'new', value: 'xoxb-new' }
  const config = withSlack(environment, access)
  expect(config.slack).toMatchObject({ botToken: 'xoxb-new', botUserId: 'UNEW', botName: 'new' })
  expect(config.channel).toEqual({ botUserId: 'UNEW', botName: 'new' })
  expect(withSlack(withoutClient, access).slack?.botToken).toBe('xoxb-new')
})
