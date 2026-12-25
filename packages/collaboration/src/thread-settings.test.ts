import { describe, expect, it } from 'vitest'
import { resolveThreadSettings, validateTuneValues, type TuneScope } from './thread-settings.js'

const scope: TuneScope = {
  models: ['m-org', 'm-channel', 'm-thread'],
  connectors: ['crm', 'linear'],
  org: { model: 'm-org', effort: 'low' },
  withoutEffort: ['m-channel'],
}

describe('resolveThreadSettings (AC2)', () => {
  it('takes the org default when no level sets a value; Connectors: all enabled for the channel', () => {
    expect(resolveThreadSettings({}, {}, scope)).toEqual({
      model: { value: 'm-org', level: 'org' },
      effort: { value: 'low', level: 'org' },
      connectors: { value: ['crm', 'linear'], level: 'channel' },
    })
  })

  it('takes the channel default over the org', () => {
    const channel = { model: 'm-channel', effort: 'medium', connectors: ['linear'] } as const
    expect(resolveThreadSettings({}, { ...channel, connectors: ['linear'] }, scope)).toEqual({
      model: { value: 'm-channel', level: 'channel' },
      effort: { value: 'medium', level: 'channel' },
      connectors: { value: ['linear'], level: 'channel' },
    })
  })

  it('takes the thread override over both, per field', () => {
    const channel = { model: 'm-channel', effort: 'medium' } as const
    expect(resolveThreadSettings({ model: 'm-thread', connectors: [] }, channel, scope)).toEqual({
      model: { value: 'm-thread', level: 'thread' },
      effort: { value: 'medium', level: 'channel' },
      connectors: { value: [], level: 'thread' },
    })
  })

  it('leaves the effort open when nothing sets it', () => {
    const { effort } = resolveThreadSettings({}, {}, { ...scope, org: { model: 'm-org' } })
    expect(effort).toEqual({ value: undefined, level: 'org' })
  })

  it('never shows a Connector that is not enabled for the channel', () => {
    const { connectors } = resolveThreadSettings({ connectors: ['gone', 'crm'] }, {}, scope)
    expect(connectors).toEqual({ value: ['crm'], level: 'thread' })
  })
})

describe('validateTuneValues (AC3, AC4)', () => {
  const environments = [{ id: 'e-1', name: 'Alpha' }]
  const allowed = {
    models: scope.models,
    efforts: ['low', 'medium', 'high'],
    connectors: scope.connectors,
    withoutEffort: scope.withoutEffort,
    environments,
  }

  it.each([
    ['defaults', { model: null, effort: null, connectors: null, environmentId: null }],
    [
      'allowed values',
      { model: 'm-thread', effort: 'high', connectors: ['crm'], environmentId: 'e-1' },
    ],
    ['no Connector at all', { model: null, effort: null, connectors: [], environmentId: null }],
  ])('accepts %s', (_, values) => {
    expect(validateTuneValues(values, scope, environments)).toEqual({ ok: true, values })
  })

  it('puts Connectors in the channel order, once each', () => {
    const values = { model: null, effort: null, connectors: ['linear', 'crm', 'linear'] }
    expect(validateTuneValues(values, scope, environments)).toEqual({
      ok: true,
      values: { ...values, connectors: ['crm', 'linear'], environmentId: null },
    })
  })

  it('reads a save queued without an environment as the default', () => {
    const values = { model: 'm-thread', effort: null, connectors: null }
    expect(validateTuneValues(values, scope, environments)).toEqual({
      ok: true,
      values: { ...values, environmentId: null },
    })
  })

  const ok = { model: null, effort: null, connectors: null }
  it.each([
    ['a model not allowed', { ...ok, model: 'm-gone' }],
    ['an unknown effort', { ...ok, effort: 'turbo' }],
    ['a Connector not enabled for the channel', { ...ok, connectors: ['crm', 'posthog'] }],
    ['an environment that is not selectable', { ...ok, environmentId: 'e-old' }],
    ['a missing field', { model: null, effort: null }],
    ['an unknown field', { ...ok, token: 'x' }],
    ['no object', 'm-org'],
    ['nothing', undefined],
  ])('refuses %s with the allowed values', (_, values) => {
    expect(validateTuneValues(values, scope, environments)).toEqual({ ok: false, allowed })
  })
})
