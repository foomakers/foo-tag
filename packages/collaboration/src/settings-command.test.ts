import { describe, expect, it } from 'vitest'
import { parseSettingsCommand } from './settings-command.js'

describe('parseSettingsCommand', () => {
  it.each([
    ['model', { field: 'model', action: 'show' }],
    ['effort', { field: 'effort', action: 'show' }],
    ['  MODEL\n', { field: 'model', action: 'show' }],
    ['model gpt-b', { field: 'model', action: 'set', value: 'gpt-b' }],
    [' Model \t openai/GPT-B:free ', { field: 'model', action: 'set', value: 'openai/GPT-B:free' }],
    ['effort high', { field: 'effort', action: 'set', value: 'high' }],
    ['EFFORT High', { field: 'effort', action: 'set', value: 'high' }],
    ['effort extreme', { field: 'effort', action: 'set', value: 'extreme' }],
    ['model default', { field: 'model', action: 'clear' }],
    ['Effort  DEFAULT', { field: 'effort', action: 'clear' }],
  ])('parses %j', (text, expected) => {
    expect(parseSettingsCommand(text)).toStrictEqual(expected)
  })

  it.each([
    'model gpt-b please',
    'effort high now',
    'model default please',
    'models',
    'model: gpt-b',
    'effortless',
    'which model',
    'set model gpt-b',
    'status',
    '',
  ])('returns null for %j', text => {
    expect(parseSettingsCommand(text)).toBeNull()
  })
})
