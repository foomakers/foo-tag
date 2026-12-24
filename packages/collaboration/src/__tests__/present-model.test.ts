import { expect, it } from 'vitest'
import { presentModelRefused } from '../index.js'

it('names the refused model, the allowed ids in order and how to change it', () => {
  const text = presentModelRefused('gpt-gone', ['claude-a', 'gpt-b'])
  expect(text).toContain('gpt-gone')
  expect(text).toMatch(/claude-a.*gpt-b/s)
  expect(text).toContain('model <id>')
  expect(text).toContain('model default')
})
