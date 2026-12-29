import { expect, it } from 'vitest'
import { dockerAgents } from './catalogue.js'

it('pins only locally installed agents to their own binary, image recipe and protocol', () => {
  expect(Object.keys(dockerAgents).sort()).toEqual(['claude-code', 'pi'])
  expect(dockerAgents.pi).toMatchObject({
    version: '1.4.0',
    command: 'pi',
    protocol: 'rpc',
  })
  expect(dockerAgents['claude-code']).toMatchObject({
    version: '2.1.358',
    command: 'claude',
    protocol: 'stream-json',
    image: 'foo-claude-code:2.1.358',
  })
  expect(dockerAgents['claude-code'].dockerfile).toContain('@anthropic-ai/claude-code@2.1.358')
  expect(dockerAgents['claude-code'].dockerfile).not.toMatch(/\b(?:ARG|ENV|ADD)\b/)
})
