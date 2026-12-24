import { describe, expect, it, onTestFinished } from 'vitest'
import type { ProviderSettings, ThreadSettings } from '@learnn/shared'
import { collaborationStore, openTestDb } from '@learnn/storage-sqlite'
import { applySettingsCommand } from '../settings-command.js'

const settings: ProviderSettings = {
  models: [
    { id: 'claude-a', provider: 'anthropic', effort: true },
    { id: 'claude-plain', provider: 'anthropic' },
    { id: 'gpt-b', provider: 'openai', inputLimit: 1000, effort: true },
    { id: 'or-off', provider: 'openrouter', inputLimit: 1000 },
  ],
  defaultModel: 'claude-a',
}
const withEffort: ProviderSettings = { ...settings, defaultEffort: 'medium' }
const thread = { teamId: 'T1', channelId: 'C1', threadTs: '1.1' }
const allowedModels = ['claude-a', 'claude-plain', 'gpt-b']
const efforts = ['low', 'medium', 'high']

async function setup(saved: ThreadSettings = {}, org = settings) {
  const db = openTestDb()
  onTestFinished(() => {
    db.close()
  })
  const { threadSettings: threads } = collaborationStore(db)
  await threads.setThreadSettings(thread, saved)
  const access = { settings: org, isOn: (p: string) => p !== 'openrouter' }
  const deps = { access: async () => access, threads }
  const apply = (command: Parameters<typeof applySettingsCommand>[2]) =>
    applySettingsCommand(deps, thread, command)
  return { apply, stored: () => threads.getThreadSettings(thread) }
}

const show = (field: 'model' | 'effort') => ({ field, action: 'show' as const })
const clear = (field: 'model' | 'effort') => ({ field, action: 'clear' as const })
const set = (field: 'model' | 'effort', value: string) => ({ field, action: 'set' as const, value })

describe('set', () => {
  it.each([
    { field: 'model' as const, value: 'gpt-b', kept: { effort: 'low' as const } },
    { field: 'effort' as const, value: 'high', kept: { model: 'gpt-b' } },
  ])('saves and confirms an allowed $field, keeping the other', async ({ field, value, kept }) => {
    const { apply, stored } = await setup(kept)
    const reply = await apply(set(field, value))
    expect(reply).toContain(value)
    expect(reply).not.toMatch(/not sent/i)
    expect(await stored()).toEqual({ ...kept, [field]: value })
  })

  it.each([
    { field: 'model' as const, value: 'sk-fake-0123456789', allowed: allowedModels },
    { field: 'model' as const, value: '<!channel>', allowed: allowedModels },
    { field: 'model' as const, value: 'GPT-B', allowed: allowedModels },
    { field: 'model' as const, value: 'or-off', allowed: allowedModels },
    { field: 'effort' as const, value: 'sk-fake-0123456789', allowed: efforts },
    { field: 'effort' as const, value: '<!channel>', allowed: efforts },
  ])('refuses $field $value without saving or echoing it', async ({ field, value, allowed }) => {
    const saved = { model: 'claude-plain', effort: 'low' as const }
    const { apply, stored } = await setup(saved)
    const reply = await apply(set(field, value))
    for (const id of allowed) expect(reply).toContain(id)
    expect(reply).not.toContain(value)
    expect(await stored()).toEqual(saved)
  })
})

describe('show', () => {
  it.each([
    { name: 'default model', field: 'model' as const, saved: {}, now: '`claude-a` (default)' },
    {
      name: 'thread model',
      field: 'model' as const,
      saved: { model: 'gpt-b' },
      now: '`gpt-b` (thread)',
    },
    { name: 'default effort', field: 'effort' as const, saved: {}, now: '`medium` (default)' },
    {
      name: 'thread effort',
      field: 'effort' as const,
      saved: { effort: 'high' as const },
      now: '`high` (thread)',
    },
  ])('$name with its origin and the allowed values', async ({ field, saved, now }) => {
    const { apply, stored } = await setup(saved, withEffort)
    const reply = await apply(show(field))
    expect(reply).toContain(now)
    for (const id of field === 'model' ? allowedModels : efforts) expect(reply).toContain(id)
    expect(reply).not.toContain('or-off')
    expect(await stored()).toEqual(saved)
  })

  it('says the provider default applies when no effort is configured', async () => {
    const { apply } = await setup()
    const reply = await apply(show('effort'))
    expect(reply).toMatch(/provider default/i)
    for (const level of efforts) expect(reply).toContain(level)
  })

  it.each(['gpt-gone', 'or-off'])('says the thread model %s is not available', async model => {
    const { apply, stored } = await setup({ model })
    const reply = await apply(show('model'))
    expect(reply).toMatch(/(not|no longer) available/i)
    for (const id of allowedModels) expect(reply).toContain(id)
    expect(await stored()).toEqual({ model })
  })
})

describe('clear', () => {
  const saved = { model: 'gpt-b', effort: 'high' as const }

  it.each([
    { field: 'model' as const, org: settings, now: /claude-a/, left: { effort: 'high' } },
    { field: 'effort' as const, org: withEffort, now: /medium/, left: { model: 'gpt-b' } },
    { field: 'effort' as const, org: settings, now: /provider default/i, left: { model: 'gpt-b' } },
  ])('of $field keeps the other and replies $now', async ({ field, org, now, left }) => {
    const { apply, stored } = await setup(saved, org)
    expect(await apply(clear(field))).toMatch(now)
    expect(await stored()).toEqual(left)
  })
})

describe('effort on a model without effort support', () => {
  it.each([
    {
      name: 'set model',
      saved: { effort: 'high' as const },
      command: set('model', 'claude-plain'),
    },
    { name: 'set effort', saved: { model: 'claude-plain' }, command: set('effort', 'high') },
    {
      name: 'show effort',
      saved: { model: 'claude-plain', effort: 'high' as const },
      command: show('effort'),
    },
  ])('$name says it is not sent', async ({ saved, command }) => {
    const { apply } = await setup(saved)
    expect(await apply(command)).toMatch(/not sent/i)
  })
})
