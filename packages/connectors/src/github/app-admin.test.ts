import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { inspect } from 'node:util'
import type { ConfigStore } from '@learnn/shared'
import { InMemorySecrets } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { appKey, FakeGitHubApp } from '../test-utils/index.js'
import {
  removeGitHubApp,
  saveGitHubApp,
  viewGitHubApp,
  type GitHubAppAdminDeps,
} from './app-admin.js'

const first = appKey()
const second = appKey()
const stranger = appKey()
const pair = { appId: '81042', privateKey: first.privateKey }
const environment = { id: '81016', privateKey: stranger.privateKey }
const pkcs1 = createPrivateKey(first.privateKey).export({ type: 'pkcs1', format: 'pem' }).toString()
const bodyOf = (pem: string) => pem.split('\n').slice(1, -2).join('')

function setup({
  config = {},
  env,
}: { config?: Partial<ConfigStore>; env?: typeof environment } = {}) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const github = new FakeGitHubApp([
    {
      id: '81042',
      name: 'Atlante Demo',
      slug: 'atlante-demo',
      keys: { first, second },
    },
  ])
  const secrets = new InMemorySecrets()
  const logs: unknown[] = []
  const log = (...entry: unknown[]) => void logs.push(entry)
  const deps: GitHubAppAdminDeps = {
    config: { ...ports.config, ...config },
    secrets,
    environment: env,
    logger: { info: log, warn: log },
    fetch: github.fetch,
  }
  return {
    github,
    secrets,
    logs,
    deps,
    config: ports.config,
    save: (change: unknown = pair, over: Partial<GitHubAppAdminDeps> = {}) =>
      saveGitHubApp({ ...deps, ...over }, 'g-1', change),
    remove: () => removeGitHubApp(deps, 'g-1'),
    view: () => viewGitHubApp(deps),
    /** The key the store points at. */
    active: async () => {
      const saved = await ports.config.getGitHubApp()
      return saved && (await secrets.get(saved.keyRef))
    },
    /** References whose key still exists. */
    kept: async () => {
      const refs = secrets.names.map(name => `${name}:1`)
      const values = await Promise.all(refs.map(ref => secrets.get(ref)))
      return refs.filter((_, i) => values[i] !== undefined)
    },
  }
}

describe('save (AC2)', () => {
  it('stores App ID and key together, even when no repository is accessible', async () => {
    const { save, view, active, github, config, logs } = setup({ env: environment })
    expect(await save()).toEqual({ status: 'saved' })
    expect(await active()).toBe(first.privateKey)
    expect(await view()).toMatchObject({
      source: 'console',
      appId: '81042',
      environmentAppId: '81016',
    })
    expect(github.calls[0]).toBe('GET /app')
    expect(logs).toEqual([
      [{ actor: 'g-1', target: 'github-app', fields: ['appId', 'key'] }, 'console setting saved'],
    ])
    const seen = inspect([await view(), await config.getGitHubApp(), logs], { depth: null })
    expect(seen).not.toContain(bodyOf(first.privateKey).slice(0, 40))
  })

  it.each([
    ['escaped line breaks', first.privateKey.replaceAll('\n', '\\n')],
    ['line breaks lost in a single-line field', first.privateKey.replaceAll('\n', '')],
    ['Windows line breaks and spaces around', `  ${first.privateKey.replaceAll('\n', '\r\n')} `],
    ['the PKCS#1 file GitHub downloads', pkcs1],
  ])('accepts a key with %s', async (_, privateKey) => {
    const { save, active } = setup()
    expect(await save({ appId: ' 81042 ', privateKey })).toEqual({ status: 'saved' })
    const stored = createPrivateKey((await active()) ?? '')
    expect(stored.equals(createPrivateKey(first.privateKey))).toBe(true)
  })

  it.each<[string, object, string]>([
    ['an App ID that is not a number', { appId: 'Iv1.abc' }, 'appId'],
    ['no App ID', { appId: '' }, 'appId'],
    ['no key', { privateKey: undefined }, 'privateKey'],
    ['text that is not a key', { privateKey: 'hello' }, 'privateKey'],
    ['a public key', { privateKey: first.publicKey }, 'privateKey'],
    [
      'a key of another kind',
      {
        privateKey: generateKeyPairSync('ed25519').privateKey.export({
          type: 'pkcs8',
          format: 'pem',
        }),
      },
      'privateKey',
    ],
  ])('refuses %s without asking GitHub', async (_, over, field) => {
    const { save, active, github, secrets } = setup()
    expect(await save({ ...pair, ...over })).toEqual({ status: 'invalid', field })
    expect([github.calls, secrets.names, await active()]).toEqual([[], [], undefined])
  })

  it.each([undefined, 'text', [], { ...pair, source: 'console' }])(
    'refuses a malformed request: %j',
    async request => {
      const { deps, github, secrets } = setup()
      expect(await saveGitHubApp(deps, 'g-1', request)).toMatchObject({ status: 'invalid' })
      expect([github.calls, secrets.names]).toEqual([[], []])
    },
  )

  it.each<[string, object, FakeGitHubApp['network'], string]>([
    ['a key of another App', { ...pair, privateKey: stranger.privateKey }, 'up', 'key-refused'],
    ['an App that does not exist', { ...pair, appId: '99' }, 'up', 'key-refused'],
    ['GitHub failing', pair, 'down', 'key-unreachable'],
    ['GitHub not answering in time', pair, 'stalled', 'key-unreachable'],
  ])('keeps the previous credentials on %s', async (_, change, network, status) => {
    const { save, active, github, secrets } = setup()
    await save({ ...pair, privateKey: second.privateKey })
    github.network = network
    expect(await save(change)).toEqual({ status })
    expect(await active()).toBe(second.privateKey)
    expect(secrets.names).toHaveLength(1)
  })
})

describe('rotation', () => {
  it('gives the same App ID a new reference and deletes the key it replaced', async () => {
    const { save, config, active, kept, secrets } = setup()
    await save()
    const before = await config.getGitHubApp()
    expect(await save({ ...pair, privateKey: second.privateKey })).toEqual({ status: 'saved' })
    const after = await config.getGitHubApp()
    expect(after?.appId).toBe(before?.appId)
    expect(after?.keyRef).not.toBe(before?.keyRef)
    expect(await active()).toBe(second.privateKey)
    expect(new Set(secrets.names).size).toBe(2)
    expect(await kept()).toEqual([after?.keyRef])
  })

  it('stays saved when the replaced key cannot be deleted, and says so without the key', async () => {
    const { save, active, secrets, logs } = setup()
    await save()
    secrets.delete = () => Promise.reject(new Error('AccessDenied'))
    expect(await save({ ...pair, privateKey: second.privateKey })).toEqual({ status: 'saved' })
    expect(await active()).toBe(second.privateKey)
    expect(inspect(logs, { depth: null })).toMatch(/github-app\/[a-z0-9]+:1/)
    expect(inspect(logs, { depth: null })).not.toContain('PRIVATE KEY')
  })
})

describe('failed writes', () => {
  it('keeps the previous credentials when the secrets service fails', async () => {
    const { save, active, secrets } = setup()
    await save()
    secrets.failing = true
    await expect(save({ ...pair, privateKey: second.privateKey })).rejects.toThrow()
    secrets.failing = false
    expect(await active()).toBe(first.privateKey)
  })

  it('deletes the new key when its reference could not be saved', async () => {
    const { save, active, kept, config, deps } = setup()
    await save()
    const down = { ...deps.config, replaceGitHubApp: () => Promise.reject(new Error('throttled')) }
    await expect(
      save({ ...pair, privateKey: second.privateKey }, { config: down }),
    ).rejects.toThrow('throttled')
    expect(await active()).toBe(first.privateKey)
    expect(await kept()).toEqual([(await config.getGitHubApp())?.keyRef])
  })

  it('keeps the new key when the write landed and only its answer was lost', async () => {
    const { save, active, deps, config } = setup()
    await save()
    const lost: GitHubAppAdminDeps['config'] = {
      ...deps.config,
      replaceGitHubApp: async app => {
        await config.replaceGitHubApp(app)
        throw new Error('answer lost')
      },
    }
    await expect(
      save({ ...pair, privateKey: second.privateKey }, { config: lost }),
    ).rejects.toThrow('answer lost')
    expect(await active()).toBe(second.privateKey)
  })

  it('keeps the new key when the store cannot say which one is in use', async () => {
    const { save, kept, deps } = setup()
    const down: GitHubAppAdminDeps['config'] = {
      ...deps.config,
      getGitHubApp: () => Promise.reject(new Error('down')),
      replaceGitHubApp: () => Promise.reject(new Error('throttled')),
    }
    await expect(save(pair, { config: down })).rejects.toThrow('throttled')
    expect(await kept()).toHaveLength(1)
  })
})

describe('removal (AC5)', () => {
  it('goes back to the environment App and deletes the key', async () => {
    const { save, remove, view, kept, logs } = setup({ env: environment })
    expect(await view()).toMatchObject({ source: 'environment', appId: '81016' })
    await save()
    expect(await remove()).toEqual({ status: 'removed' })
    expect(await view()).toMatchObject({ source: 'environment', appId: '81016' })
    expect(await kept()).toEqual([])
    expect(logs.at(-1)).toEqual([
      { actor: 'g-1', target: 'github-app', fields: ['removed'] },
      'console setting saved',
    ])
  })

  it('goes back to no App when the environment has none', async () => {
    const { save, remove, view } = setup()
    await save()
    await remove()
    const shown = await view()
    expect(shown.source).toBeNull()
    expect(shown.appId).toBeUndefined()
  })

  it('is quiet when there is nothing to remove', async () => {
    const { remove, logs } = setup()
    expect(await remove()).toEqual({ status: 'removed' })
    expect(logs).toEqual([])
  })

  it('keeps the key when the reference could not be cleared', async () => {
    const { save, active, deps } = setup()
    await save()
    const down = { ...deps.config, replaceGitHubApp: () => Promise.reject(new Error('throttled')) }
    await expect(removeGitHubApp({ ...deps, config: down }, 'g-1')).rejects.toThrow('throttled')
    expect(await active()).toBe(first.privateKey)
  })
})
