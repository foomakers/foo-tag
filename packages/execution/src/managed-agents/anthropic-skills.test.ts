import { expect, it } from 'vitest'
import type { FetchInit, FetchResponse } from './anthropic-managed-agents.js'
import { AnthropicSkillsApi } from './anthropic-skills.js'
import { ManagedAgentsSessionError, SkillRefusedError } from './sdk.js'

const files = [
  { path: 'SKILL.md', content: Buffer.from('---\nname: notes\n---\n') },
  { path: 'scripts/run.sh', content: Buffer.from([0, 255, 10]) },
]

function setup(status: number, body: unknown) {
  const calls: { url: string; init: FetchInit | undefined }[] = []
  const api = new AnthropicSkillsApi({
    apiKey: 'key-123',
    baseUrl: 'https://ma.test',
    fetch: async (url, init): Promise<FetchResponse> => {
      calls.push({ url, init })
      return { ok: status < 300, status, json: async () => body, body: null }
    },
  })
  return { api, calls }
}

async function sent(init: FetchInit | undefined) {
  const parts = (init?.body as FormData).getAll('files[]') as File[]
  return Promise.all(parts.map(async f => [f.name, Buffer.from(await f.arrayBuffer())]))
}

it('creates a skill from its files under one directory, and returns its first version', async () => {
  const { api, calls } = setup(200, { id: 'skill_1', latest_version_id: 'skver_1' })
  expect(await api.createSkill('notes', files)).toEqual({ skillId: 'skill_1', version: 'skver_1' })
  const [{ url, init }] = calls as [(typeof calls)[number]]
  expect([init?.method, url]).toEqual(['POST', 'https://ma.test/v1/skills'])
  expect(await sent(init)).toEqual([
    ['notes/SKILL.md', files[0]!.content],
    ['notes/scripts/run.sh', files[1]!.content],
  ])
  // The boundary is the transport's: a content type of ours would hide it.
  expect(init?.headers).toEqual({ 'x-api-key': 'key-123', 'anthropic-version': '2026-10-21' })
})

it('adds a version to a skill', async () => {
  const { api, calls } = setup(200, { id: 'skver_2', skill_id: 'skill_1' })
  expect(await api.addVersion('skill/1', 'notes', files)).toEqual({ version: 'skver_2' })
  expect(calls[0]?.url).toBe('https://ma.test/v1/skills/skill%2F1/versions')
})

it.each([400, 404, 409, 413, 422])('a %i refuses that skill, with its reason', async status => {
  const { api } = setup(status, { error: { message: 'name must be lowercase' } })
  const failure = await api.createSkill('notes', files).catch((e: unknown) => e)
  expect(failure).toBeInstanceOf(SkillRefusedError)
  expect(failure).toMatchObject({ status, message: `HTTP ${status}: name must be lowercase` })
})

it.each([401, 403, 429, 500, 529])('a %i says nothing about the skill', async status => {
  const { api } = setup(status, {})
  await expect(api.createSkill('notes', files)).rejects.toBeInstanceOf(ManagedAgentsSessionError)
})

it('never takes an answer without a version', async () => {
  const { api } = setup(200, { id: 'skill_1', latest_version: '1759178010641129' })
  await expect(api.createSkill('notes', files)).rejects.toBeInstanceOf(ManagedAgentsSessionError)
})
