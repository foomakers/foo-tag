import { openSqliteStorage } from '@learnn/storage-sqlite'
import { expect, it } from 'vitest'
import { linkedChannels, repositoriesReader } from '../repositories.js'

const binding = { allowlist: [], admins: [] }
const declared = { channels: [{ channelId: 'C_ENV', repo: 'org/env' }] }

/** `C_ENV` is declared, `C_LINKED` linked in the console, `C_GONE` no longer declared. */
async function setup() {
  const { config } = openSqliteStorage().ports
  await config.putBinding({ ...binding, channelId: 'C_ENV', repo: 'org/env' })
  await config.putBinding({ ...binding, channelId: 'C_GONE', repo: 'org/gone' })
  await config.addBinding({ ...binding, channelId: 'C_LINKED', name: 'release' })
  const saved = { repos: ['org/web'], defaultRepo: 'org/web' }
  for (const channelId of ['C_LINKED', 'C_UNKNOWN'])
    await config.putChannelDefaults({ channelId, ...saved })
  return config
}

it.each([
  ['C_ENV', { allowed: ['org/env'], defaultRepo: 'org/env' }],
  ['C_LINKED', { allowed: ['org/web'], defaultRepo: 'org/web' }],
  ['C_GONE', { allowed: [] }],
  ['C_UNKNOWN', { allowed: [] }],
])('the repositories of %s', async (channelId, repositories) => {
  expect(await repositoriesReader(declared, await setup())(channelId)).toEqual(repositories)
})

it('every linked channel is listed, with the repository of the declared one', async () => {
  const listed = await linkedChannels(declared, await setup())
  expect(listed.map(c => [c.channelId, c.repo])).toEqual([
    ['C_ENV', 'org/env'],
    ['C_GONE', undefined],
    ['C_LINKED', undefined],
  ])
})
