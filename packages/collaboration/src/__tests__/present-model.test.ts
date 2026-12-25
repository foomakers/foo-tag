import { expect, it } from 'vitest'
import { presentModelRefused } from '../index.js'

it('names the refused model, the allowed ids in order and how to change it', () => {
  const text = presentModelRefused('gpt-gone', ['claude-a', 'gpt-b'], 'thread')
  expect(text).toContain('gpt-gone')
  expect(text).toMatch(/claude-a.*gpt-b/s)
  expect(text).toContain('model <id>')
  expect(text).toContain('model default')
})

it('sends a refused channel default to a thread choice or a channel admin, not to a reset', () => {
  const text = presentModelRefused('gpt-gone', ['claude-a', 'gpt-b'], 'channel')
  expect(text).toMatch(/channel default model `gpt-gone`.*claude-a.*gpt-b/s)
  expect(text).toContain('model <id>')
  expect(text).toContain('channel admin')
  expect(text).not.toContain('model default')
})

it('asks for a provider when none was ever configured (#174)', () => {
  expect(presentModelRefused('', [], 'default')).toBe(
    'No AI provider is configured. Ask an org admin to add one in the console.',
  )
})
