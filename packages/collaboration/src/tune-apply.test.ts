import { describe, expect, it } from 'vitest'
import {
  plainText,
  untrusted,
  type EnvironmentItem,
  type LinkConfig,
  type ThreadSettings,
  type TuneValues,
} from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import type { TuneScope } from './thread-settings.js'
import { applyTune, type ApplyTuneDeps } from './tune-apply.js'
import { issueTuneLink } from './tune-command.js'
import type { TuneSave } from './tune.js'

const config: LinkConfig = {
  signingKey: 'k'.repeat(32),
  consoleUrl: 'https://console.example',
  ttlMs: 600_000,
}
const START = 1_000
const who = { teamId: 'T1', userId: 'U1', channelId: 'C1', threadTs: '1.0' }
const user = { teamId: 'T1', userId: 'U1' }
const ada = { id: 'g-1', email: 'ada@example.com' }
const none: TuneValues = { model: null, effort: null, connectors: null, environmentId: null }
const environment = (id: string, name: string, model = 'm-1'): EnvironmentItem => ({
  id,
  name,
  agent: 'pi',
  provider: 'anthropic',
  model,
  setupScript: '',
  variables: [],
})
/** `gone` is a model no longer allowed. */
const rules = async () => ({
  check: (e: EnvironmentItem) =>
    e.model === 'gone' ? { field: 'model' as const, allowed: ['m-1'] } : undefined,
})

async function setup(before: ThreadSettings = {}) {
  const { collaboration, config: channelDefaults } = openSqliteStorage().ports
  const { identityLinks, allowlist, threadSettings, publishLedger } = collaboration
  await allowlist.add('C1', 'U1', 'allowlist')
  await identityLinks.link({ user, generation: 0, account: ada })
  await threadSettings.setThreadSettings(who, before)
  const issue = { store: identityLinks, config, now: () => START }
  const token = (await issueTuneLink(issue, who))?.split('#')[1] ?? ''
  const scope: TuneScope = {
    models: ['m-org', 'm-2', 'm-3'],
    connectors: ['crm', 'linear'],
    org: { model: 'm-org' },
    withoutEffort: ['m-3'],
  }
  const notes: { channelId: string; threadTs: string; text: string }[] = []
  const deps: ApplyTuneDeps = {
    links: identityLinks,
    allowlist,
    threads: threadSettings,
    channels: channelDefaults,
    environments: { store: channelDefaults, rules },
    ledger: publishLedger,
    config,
    scopeOf: () => scope,
    publish: async note => void notes.push({ ...note, text: plainText(note.text) }),
  }
  let id = 0
  const saveOf = (values: Partial<TuneValues>, over: Partial<TuneSave> = {}): TuneSave => ({
    id: `s-${++id}`,
    token,
    accountId: ada.id,
    acceptedAt: START,
    values: { ...none, ...values },
    ...over,
  })
  const saved = () => threadSettings.getThreadSettings(who)
  const stores = { allowlist, identityLinks, threadSettings, channelDefaults }
  return { deps, scope, notes, saveOf, saved, ...stores }
}

describe('applyTune (AC3)', () => {
  it('applies the values and notes in the thread who changed what, old to new', async () => {
    const { deps, notes, saveOf, saved } = await setup({ effort: 'low' })
    const values = { model: 'm-2', effort: 'high', connectors: ['crm'] } as const
    expect(await applyTune(deps, saveOf({ ...values, connectors: ['crm'] }))).toBe('applied')
    expect(await saved()).toEqual(values)
    expect(notes).toEqual([
      {
        channelId: 'C1',
        threadTs: '1.0',
        text: [
          '@U1 changed the settings of this thread:',
          'Model: `m-org` (default) → `m-2`',
          'Effort: `low` → `high`',
          'Connectors: `crm`, `linear` (default) → `crm`',
        ].join('\n'),
      },
    ])
  })

  it('notes the channel default a field leaves or falls back to', async () => {
    const { deps, notes, saveOf, channelDefaults } = await setup({ effort: 'low' })
    await channelDefaults.putChannelDefaults({ channelId: 'C1', model: 'm-3', effort: 'medium' })
    await applyTune(deps, saveOf({ model: 'm-2' }))
    expect(notes[0]?.text.split('\n').slice(1)).toEqual([
      'Model: `m-3` (default) → `m-2`',
      'Effort: `low` → `medium` (default)',
    ])
  })

  it('names only the fields that changed; a default clears the override', async () => {
    const { deps, notes, saveOf, saved } = await setup({ model: 'm-2', effort: 'low' })
    expect(await applyTune(deps, saveOf({ model: 'm-2', connectors: [] }))).toBe('applied')
    expect(await saved()).toEqual({ model: 'm-2', connectors: [] })
    expect(notes[0]?.text.split('\n').slice(1)).toEqual([
      'Effort: `low` → provider default (default)',
      'Connectors: `crm`, `linear` (default) → none',
    ])
  })

  it.each<[string, ThreadSettings, Partial<TuneValues>, boolean]>([
    ['the effort changed', { model: 'm-3' }, { model: 'm-3', effort: 'high' }, true],
    ['the model changed', { effort: 'high' }, { model: 'm-3', effort: 'high' }, true],
    ['no effort is set', {}, { model: 'm-3' }, false],
    ['the model takes it', {}, { model: 'm-2', effort: 'high' }, false],
    [
      'only the Connectors changed',
      { model: 'm-3', effort: 'high' },
      { model: 'm-3', effort: 'high', connectors: ['crm'] },
      false,
    ],
  ])('notes when the effort is not sent: %s', async (_, before, values, noted) => {
    const { deps, notes, saveOf } = await setup(before)
    expect(await applyTune(deps, saveOf(values))).toBe('applied')
    expect(notes[0]?.text.includes('takes no effort, so it is not sent')).toBe(noted)
  })

  it.each<[string, ThreadSettings, Partial<TuneValues>]>([
    ['nothing was set', {}, {}],
    [
      'the same values',
      { model: 'm-2', connectors: ['crm'] },
      { model: 'm-2', connectors: ['crm'] },
    ],
    ['only a disabled Connector went', { connectors: ['crm', 'gone'] }, { connectors: ['crm'] }],
  ])('posts no note when %s', async (_, before, values) => {
    const { deps, notes, saveOf, saved } = await setup(before)
    expect(await applyTune(deps, saveOf(values))).toBe('unchanged')
    expect(notes).toEqual([])
    expect(await saved()).toEqual(before)
  })

  it('applies and notes a redelivered save once, whatever was changed since', async () => {
    const { deps, notes, saveOf, saved, threadSettings } = await setup()
    const save = saveOf({ model: 'm-2' })
    await applyTune(deps, save)
    await threadSettings.setThreadSettings(who, { model: 'm-3' })
    expect(await applyTune(deps, save)).toBe('unchanged')
    expect(notes).toHaveLength(1)
    expect(await saved()).toEqual({ model: 'm-3' })
  })

  it('keeps the last of two saves', async () => {
    const { deps, notes, saveOf, saved } = await setup()
    await applyTune(deps, saveOf({ model: 'm-2' }))
    await applyTune(deps, saveOf({ model: 'm-3' }))
    expect(await saved()).toEqual({ model: 'm-3' })
    expect(notes).toHaveLength(2)
  })
})

describe('applyTune refusals and failures (AC4)', () => {
  type Started = Awaited<ReturnType<typeof setup>>
  it.each<[string, (s: Started) => unknown, Partial<TuneSave>]>([
    ['a member removed since', s => s.allowlist.remove('C1', 'U1', 'allowlist'), {}],
    ['a user unlinked since', s => s.identityLinks.unlink(user, 0), {}],
    ['a model withdrawn since', s => (s.scope.models = ['m-org']), {}],
    ['a save after the expiry', () => {}, { acceptedAt: START + config.ttlMs }],
    ['another account', () => {}, { accountId: 'g-2' }],
    ['a tampered token', () => {}, { token: 'ftl1.a.b' }],
  ])('%s changes and posts nothing', async (_, change, over) => {
    const started = await setup({ effort: 'low' })
    await change(started)
    const { deps, notes, saveOf, saved } = started
    expect(await applyTune(deps, saveOf({ model: 'm-2' }, over))).toBe('refused')
    expect(notes).toEqual([])
    expect(await saved()).toEqual({ effort: 'low' })
  })

  it('a store failure posts nothing and is retried by the queue', async () => {
    const { deps, notes, saveOf, saved } = await setup()
    const save = saveOf({ model: 'm-2' })
    const setThreadSettings = () => Promise.reject(new Error('store down'))
    const { getThreadSettings } = deps.threads
    const down = {
      getThreadSettings: getThreadSettings.bind(deps.threads),
      setThreadSettings,
    }
    await expect(applyTune({ ...deps, threads: down }, save)).rejects.toThrow('store down')
    expect(notes).toEqual([])
    expect(await saved()).toEqual({})
    expect(await applyTune(deps, save)).toBe('applied')
  })

  it('a note that cannot be posted leaves the previous settings, then a retry does both', async () => {
    const { deps, notes, saveOf, saved } = await setup({ effort: 'low' })
    const save = saveOf({ model: 'm-2' })
    const publish = () => Promise.reject(new Error('chat down'))
    await expect(applyTune({ ...deps, publish }, save)).rejects.toThrow('chat down')
    expect(await saved()).toEqual({ effort: 'low' })
    expect(await applyTune(deps, save)).toBe('applied')
    expect(notes).toHaveLength(1)
    expect(await saved()).toEqual({ model: 'm-2' })
  })
})

describe('applyTune: the repository (AC6)', () => {
  const setupRepos = async (before: ThreadSettings = {}) => {
    const s = await setup(before)
    s.deps.repositories = async () => ({
      ...{ allowed: ['org/web', 'org/api'], defaultRepo: 'org/web' },
    })
    return s
  }

  it.each([
    {
      repo: 'org/api',
      before: {},
      after: { repo: 'org/api' },
      note: ['`org/web` (default)', '`org/api`'],
    },
    { repo: '', before: {}, after: { repo: '' }, note: ['`org/web` (default)', 'none'] },
    {
      repo: null,
      before: { repo: 'org/api' },
      after: {},
      note: ['`org/api`', '`org/web` (default)'],
    },
  ])('sets $repo and notes it', async ({ before, repo, after, note }) => {
    const { deps, notes, saveOf, saved } = await setupRepos(before)
    expect(await applyTune(deps, saveOf({ repo }))).toBe('applied')
    expect(await saved()).toEqual(after)
    expect(notes[0]?.text.split('\n').slice(1)).toEqual([`Repository: ${note.join(' → ')}`])
  })

  it('leaves it alone when the save does not name it', async () => {
    const { deps, saveOf, saved } = await setupRepos({ repo: 'org/api' })
    expect(await applyTune(deps, saveOf({ model: 'm-2' }))).toBe('applied')
    expect(await saved()).toEqual({ model: 'm-2', repo: 'org/api' })
  })

  it('is refused, with every other value, once a sandbox locked another', async () => {
    const { deps, notes, saveOf, saved, threadSettings } = await setupRepos()
    await threadSettings.lockRepository(who, 'org/web')
    expect(await applyTune(deps, saveOf({ model: 'm-2', repo: 'org/api' }))).toBe('refused')
    expect(await saved()).toEqual({ repo: 'org/web', repoLocked: true })
    expect(await applyTune(deps, saveOf({ model: 'm-2', repo: 'org/web' }))).toBe('applied')
    expect(notes).toHaveLength(1)
  })

  it('is refused when it is no longer allowed', async () => {
    const { deps, saveOf, saved } = await setupRepos()
    expect(await applyTune(deps, saveOf({ repo: 'org/old' }))).toBe('refused')
    expect(await saved()).toEqual({})
  })
})

describe('applyTune environment (#162)', () => {
  async function withEnvironments(before: ThreadSettings = {}) {
    const started = await setup(before)
    const { channelDefaults: config } = started
    await config.putEnvironment(environment('e-a', 'Alpha'))
    await config.putEnvironment(environment('e-b', 'Beta <!channel>'))
    return started
  }

  it('applies the choice and notes the names, old to new', async () => {
    const { channelDefaults, deps, notes, saveOf, saved } = await withEnvironments({
      model: 'm-3',
      effort: 'high',
    })
    const kept = { model: 'm-3', effort: 'high' } as const
    await channelDefaults.setOrgDefaultEnvironment('e-a')
    expect(await applyTune(deps, saveOf({ ...kept, environmentId: 'e-b' }))).toBe('applied')
    expect(await saved()).toEqual({ ...kept, environmentId: 'e-b' })
    expect(await applyTune(deps, saveOf(kept))).toBe('applied')
    expect(await saved()).toEqual(kept)
    expect(notes.map(n => n.text.split('\n').slice(1))).toEqual([
      ['Environment: `Alpha` (default) → `Beta <!channel>`'],
      ['Environment: `Beta <!channel>` → `Alpha` (default)'],
    ])
  })

  it('marks the name as text, so it can never ping anyone', async () => {
    const { deps, saveOf } = await withEnvironments()
    const raw: string[] = []
    const publish = async (note: { text: string }) => void raw.push(note.text)
    await applyTune({ ...deps, publish }, saveOf({ environmentId: 'e-b' }))
    expect(raw[0]).toContain(untrusted('Beta <!channel>'))
  })

  it('notes a first choice when nothing was set', async () => {
    const { deps, notes, saveOf } = await withEnvironments()
    await applyTune(deps, saveOf({ environmentId: 'e-a' }))
    expect(notes[0]?.text.split('\n').slice(1)).toEqual(['Environment: none (default) → `Alpha`'])
  })

  it('refuses one that became invalid while queued', async () => {
    const { channelDefaults, deps, notes, saveOf, saved } = await withEnvironments()
    const save = saveOf({ environmentId: 'e-a' })
    await channelDefaults.putEnvironment(environment('e-a', 'Alpha', 'gone'))
    expect(await applyTune(deps, save)).toBe('refused')
    expect(notes).toEqual([])
    expect(await saved()).toEqual({})
  })
})

describe('applyTune once a sandbox exists (#163)', () => {
  const lock = { environmentId: 'e-a', model: 'm-2', effort: 'high' } as const
  async function locked(agent: 'pi' | 'managed-agents') {
    const started = await setup()
    await started.channelDefaults.putEnvironment(environment('e-a', 'Alpha'))
    await started.threadSettings.lockSandbox(who, { agent, ...lock })
    return started
  }

  it('applies the fields that are still free', async () => {
    const { deps, notes, saveOf, saved } = await locked('managed-agents')
    expect(await applyTune(deps, saveOf({ ...lock, connectors: ['crm'] }))).toBe('applied')
    expect(await saved()).toEqual({ ...lock, connectors: ['crm'], lockedAgent: 'managed-agents' })
    expect(notes[0]?.text.split('\n')).toHaveLength(2)
  })

  it('on pi applies model and effort for the next run', async () => {
    const { deps, saveOf, saved } = await locked('pi')
    const next = { environmentId: 'e-a', model: 'm-3', effort: 'low' } as const
    expect(await applyTune(deps, saveOf(next))).toBe('applied')
    expect(await saved()).toEqual({ ...next, lockedAgent: 'pi' })
  })

  it('restores only free fields when the note cannot be posted', async () => {
    const { deps, saveOf, saved } = await locked('managed-agents')
    const publish = () => Promise.reject(new Error('slack down'))
    const save = saveOf({ ...lock, connectors: ['crm'] })
    await expect(applyTune({ ...deps, publish }, save)).rejects.toThrow('slack down')
    expect(await saved()).toEqual({ ...lock, lockedAgent: 'managed-agents' })
  })

  it('a save queued before the sandbox started changes nothing and is answered once', async () => {
    const { deps, notes, saveOf, saved } = await locked('managed-agents')
    const save = saveOf({ model: 'm-3', connectors: ['crm'] })
    expect(await applyTune(deps, save)).toBe('refused')
    expect(await applyTune(deps, save)).toBe('unchanged')
    expect(await saved()).toEqual({ ...lock, lockedAgent: 'managed-agents' })
    expect(notes).toHaveLength(1)
    for (const part of ['`Alpha`', '`m-2`', '`high`', 'new thread'])
      expect(notes[0]?.text).toContain(part)
  })
})
