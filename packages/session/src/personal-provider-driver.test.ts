import { expect, it } from 'vitest'
import type { PersonalRunOwner } from '@learnn/execution'
import { bindPersonalProviderDriver } from './personal-provider-driver.js'

it('binds only the verified scope for the selected provider, not prompt or tool input', async () => {
  const observed: PersonalRunOwner[] = []
  const driver = bindPersonalProviderDriver('codex', async owner => {
    observed.push(owner)
    return undefined
  })
  const scope = {
    user: { teamId: 'team', userId: 'alice' },
    accountId: 'account',
    channelId: 'channel',
    provider: 'codex',
    runId: 'run',
  } as const
  await expect(
    driver.signIn({ ...scope, provider: 'claude-code' }, new AbortController().signal),
  ).resolves.toBeUndefined()
  expect(observed).toEqual([])
  await driver.signIn(scope, new AbortController().signal)
  expect(observed).toEqual([
    {
      teamId: 'team',
      userId: 'alice',
      accountId: 'account',
      channelId: 'channel',
      provider: 'codex',
      runId: 'run',
    },
  ])
})
