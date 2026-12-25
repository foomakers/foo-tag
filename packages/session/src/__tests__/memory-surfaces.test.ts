import Anthropic from '@anthropic-ai/sdk'
import type { SessionCreateParams } from '@anthropic-ai/sdk/resources/beta/sessions/sessions'
import { testAdmission } from '../test-utils/test-admission.js'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  makeTestConfig,
  FakeConversationPublisher,
  makeChannelMessage,
  withChannels,
} from '@learnn/shared/test-utils'
import { createLogger, mention } from '@learnn/shared'
import { openTestDb, sessionStore, SqliteInputStore } from '@learnn/storage-sqlite'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { renderMemoryProposal } from '@learnn/collaboration'
import {
  MemoryProposals,
  ManagedAgentsSandboxProvider,
  AnthropicManagedAgentsSdk,
  loadSkills,
  memoryTool,
  type FetchLike,
  type FetchInit,
} from '@learnn/execution'
import { InMemoryCloneSkillReader } from '@learnn/execution/test-utils'
import { createBudget, setTariff } from '../budget/index.js'
import { RealAnthropicClient } from '../coordinator.js'
import { SandboxSkillExecutor } from '../skills/dispatch.js'
import { handleMention } from '../pipeline.js'

// The session package resolves execution through dist. Load the real source module
// so these wire assertions exercise the adapter under edit even before a rebuild.
vi.mock('@learnn/execution', () => import('../../../execution/src/index.js'))
vi.mock('@learnn/execution/test-utils', () => import('../../../execution/src/test-utils/index.js'))

const input = { target: 'AGENTS.md', change: 'Store dates in UTC', authorId: 'impostor' }
async function setup(
  fetch: typeof globalThis.fetch = async () => {
    throw new Error('Unexpected coordinator request')
  },
) {
  const db = openTestDb()
  const budget = createBudget({ store: sessionStore(db) })
  await setTariff(sessionStore(db), 'model', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
  // The SDK captures fetch at construction. Keep token counting and usage accounting real.
  vi.stubGlobal('fetch', fetch)
  onTestFinished(() => {
    vi.unstubAllGlobals()
    db.close()
  })
  const publisher = new FakeConversationPublisher()
  return {
    publisher,
    memory: new MemoryProposals(publisher, renderMemoryProposal),
    anthropic: new RealAnthropicClient('test-key', 'model', budget, { runId: 'run', jobId: 'job' }),
    ...withChannels(makeTestConfig({ commandAllowlist: ['U_HUMAN'] })),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(db),
    backlog: new FakeGitHubBacklogApi(),
    logger: createLogger('silent'),
  }
}

const origin = 'https://managed.test'
const ids = { agentId: 'agent_recap', environmentId: 'env_recap' }
const session = 'sesn_returned_by_api'
const events = `/v1/sessions/${session}/events`
const commit = 'bc'.repeat(20)
const prompt = 'Run the repository skill "recap".'
const tool = { type: 'custom' as const, ...memoryTool }
const builtins = { type: 'agent_toolset_20260401' as const }
const text = (value: string) => ({ type: 'text' as const, text: value })
const message = { type: 'user.message' as const, content: [text('summarize changes')] }
const receipt = {
  type: 'user.custom_tool_result' as const,
  custom_tool_use_id: 'tool-from-stream',
  content: [text('posted')],
}
const openBody = {
  agent: { type: 'agent_with_overrides', id: ids.agentId, system: prompt, tools: [builtins, tool] },
  environment_id: ids.environmentId,
  resources: [
    {
      type: 'github_repository',
      url: 'https://github.com/foomakers/foo-tag',
      checkout: { type: 'commit', sha: commit },
    },
  ],
} satisfies SessionCreateParams

const repoUrl = 'https://github.com/foomakers/foo-tag'
const manifest =
  '---\nname: recap\ndescription: Done from the pinned recap manifest\n---\nSummarize changes.'
const checkout = new InMemoryCloneSkillReader({ '.agents/skills': { recap: manifest } })
const emptyCommit = 'de'.repeat(20)
const snapshots = new Map([
  [repoUrl + '@' + commit, checkout],
  [repoUrl + '@' + emptyCommit, new InMemoryCloneSkillReader({})],
])
const registeredRecapId = 'skill_01Recap'
const registeredRecap = new InMemoryCloneSkillReader({
  '.agents/skills': { recap: manifest.replace('pinned recap manifest', 'registered recap v1') },
})

function checkModel(model: unknown) {
  if (typeof model === 'string') return
  const config = fields(model)
  expect(
    Object.keys(config).every(key => ['id', 'effort', 'speed', 'inference_geo'].includes(key)),
  ).toBe(true)
  expect(config.id).toBeTypeOf('string')
  if (config.inference_geo != null) expect(config.inference_geo).toBeTypeOf('string')
  if (config.speed != null) expect(['standard', 'fast']).toContain(config.speed)
  if (config.effort != null) {
    const level = typeof config.effort === 'string' ? config.effort : fields(config.effort).type
    expect(['low', 'medium', 'high', 'xhigh', 'max']).toContain(level)
    if (typeof config.effort !== 'string') expect(config.effort).toEqual({ type: level })
  }
}

function checkOverrides(
  agent: Extract<SessionCreateParams['agent'], { type: 'agent_with_overrides' }>,
) {
  const allowed = ['id', 'type', 'version', 'system', 'tools', 'skills', 'model', 'mcp_servers']
  expect(Object.keys(agent).every(key => allowed.includes(key))).toBe(true)
  if (agent.system != null) {
    expect(agent.system).toBeTypeOf('string')
    expect(Array.from(agent.system).length).toBeLessThanOrEqual(100_000)
  }
  if (agent.model !== undefined) checkModel(agent.model)
  if (agent.mcp_servers !== undefined) {
    expect(Array.isArray(agent.mcp_servers)).toBe(true)
    for (const server of agent.mcp_servers) {
      expect(server).toEqual({ type: 'url', name: expect.any(String), url: expect.any(String) })
      expect(Array.from(server.name).length).toBeGreaterThan(0)
      expect(Array.from(server.name).length).toBeLessThanOrEqual(255)
    }
  }
}

function checkCreateFields(body: SessionCreateParams) {
  if (body.title != null) expect(body.title).toBeTypeOf('string')
  if (body.budget !== undefined) {
    expect(body.budget).toEqual({
      type: 'limit',
      max_list_cost: { currency: 'USD', amount: expect.stringMatching(/^(0|[1-9][0-9]*)$/) },
    })
  }
}

function checkAgent(agent: SessionCreateParams['agent'], withTool: boolean) {
  if (typeof agent === 'string') {
    expect(agent).toBe(ids.agentId)
    expect(withTool).toBe(false)
    return {}
  }
  expect(agent.id).toBe(ids.agentId)
  if (agent.version !== undefined)
    expect(Number.isInteger(agent.version) && agent.version >= 1).toBe(true)
  if (agent.type === 'agent') {
    expect(Object.keys(agent).every(key => ['type', 'id', 'version'].includes(key))).toBe(true)
    expect(withTool).toBe(false)
    return {}
  }
  expect(agent.type).toBe('agent_with_overrides')
  checkOverrides(agent)
  const { tools = [], skills = [] } = agent
  expect(tools.filter(entry => entry.type !== builtins.type)).toEqual(withTool ? [tool] : [])
  expect(Array.isArray(skills)).toBe(true)
  return { system: agent.system, skills }
}

function fields(value: unknown): Record<string, unknown> {
  expect(value).toBeTypeOf('object')
  expect(value).not.toBeNull()
  expect(Array.isArray(value)).toBe(false)
  return value as Record<string, unknown>
}

function checkSource(source: unknown, blockType: unknown) {
  const value = fields(source)
  switch (value.type) {
    case 'url':
      expect(value).toEqual({ type: 'url', url: expect.any(String) })
      break
    case 'file':
      expect(value).toEqual({ type: 'file', file_id: expect.any(String) })
      break
    case 'base64':
      expect(value).toEqual({
        type: 'base64',
        media_type: expect.any(String),
        data: expect.any(String),
      })
      break
    case 'text':
      expect(blockType).toBe('document')
      expect(value).toEqual({ type: 'text', media_type: 'text/plain', data: expect.any(String) })
      break
    default:
      throw new Error('Invalid content source')
  }
}

function messageText(content: unknown): string[] {
  expect(Array.isArray(content)).toBe(true)
  return (content as unknown[]).map(raw => {
    const block = fields(raw)
    switch (block.type) {
      case 'text':
        expect(block).toEqual({ type: 'text', text: expect.any(String) })
        return block.text as string
      case 'redacted':
        expect(block).toEqual({ type: 'redacted' })
        break
      case 'document':
        expect(
          Object.keys(block).every(key => ['type', 'source', 'title', 'context'].includes(key)),
        ).toBe(true)
        if (block.title != null) expect(block.title).toBeTypeOf('string')
        if (block.context != null) expect(block.context).toBeTypeOf('string')
        checkSource(block.source, block.type)
        break
      case 'image':
        expect(Object.keys(block).sort()).toEqual(['source', 'type'])
        checkSource(block.source, block.type)
        break
      default:
        throw new Error('Invalid message block')
    }
    return ''
  })
}

function outcomeText(event: Record<string, unknown>): string {
  expect(
    Object.keys(event).every(key =>
      ['type', 'description', 'rubric', 'max_iterations'].includes(key),
    ),
  ).toBe(true)
  expect(event.description).toBeTypeOf('string')
  const rubric = fields(event.rubric)
  if (rubric.type === 'text') {
    expect(rubric).toEqual({ type: 'text', content: expect.any(String) })
    expect(Array.from(rubric.content as string).length).toBeLessThanOrEqual(262144)
  } else {
    expect(rubric).toEqual({ type: 'file', file_id: expect.any(String) })
  }
  if (event.max_iterations != null) {
    expect(Number.isInteger(event.max_iterations)).toBe(true)
    expect(event.max_iterations).toBeLessThanOrEqual(20)
  }
  return event.description as string
}

function initialText(initial: unknown): string[] {
  expect(Array.isArray(initial)).toBe(true)
  expect((initial as unknown[]).length).toBeLessThanOrEqual(50)
  return (initial as unknown[]).flatMap(raw => {
    const event = fields(raw)
    if (event.type === 'user.define_outcome') return [outcomeText(event)]
    expect(Object.keys(event).sort()).toEqual(['content', 'type'])
    expect(event.type).toBe('user.message')
    return messageText(event.content)
  })
}

function checkPrompt(system: string | null | undefined, initial: unknown = []) {
  const instructions = initialText(initial)
  if (system != null) instructions.push(system)
  expect(instructions.some(text => text.includes(prompt))).toBe(true)
}

type SkillRefs = Extract<SessionCreateParams['agent'], { type: 'agent_with_overrides' }>['skills']

async function resolveRecap(skills: SkillRefs, reader: InMemoryCloneSkillReader | undefined) {
  if (!reader) throw new Error('No pinned checkout')
  if (skills?.length) {
    expect(skills).toHaveLength(1)
    const { version, ...ref } = skills[0]!
    expect(ref).toEqual({ type: 'custom', skill_id: registeredRecapId })
    if (version != null) expect(['1', 'latest']).toContain(version)
    reader = registeredRecap
  }
  const loaded = await loadSkills(reader)
  return loaded.runnable.find(skill => skill.name === 'recap')?.frontmatter.description
}

function checkMetadata(metadata: unknown) {
  if (metadata === undefined) return
  expect(metadata).toBeTypeOf('object')
  expect(Array.isArray(metadata)).toBe(false)
  const entries = Object.entries(metadata as Record<string, string>)
  expect(entries.length).toBeLessThanOrEqual(16)
  for (const [key, value] of entries) {
    expect(key.length).toBeLessThanOrEqual(64)
    expect(typeof value).toBe('string')
    expect(value.length).toBeLessThanOrEqual(512)
  }
}

function checkAdapterPrompt(system: string | null | undefined, initial: unknown) {
  if (system != null || initial !== undefined) checkPrompt(system, initial)
}

async function checkCreate(
  raw: string,
  { repositories = snapshots, withTool = true, withRecap = true, sha = commit } = {},
) {
  const body = JSON.parse(raw)
  expect(body).not.toHaveProperty('environment')
  expect(raw).not.toContain('service-secret')
  expect(body.environment_id).toBe(ids.environmentId)
  checkCreateFields(body)
  checkMetadata(body.metadata)
  expect(
    Object.keys(body).every(key =>
      [
        'agent',
        'environment_id',
        'resources',
        'initial_events',
        'metadata',
        'title',
        'budget',
        'vault_ids',
      ].includes(key),
    ),
  ).toBe(true)
  if (body.vault_ids !== undefined) expect(body.vault_ids).toEqual([])
  const { system, skills } = checkAgent(body.agent, withTool)
  // The adapter delivers the instruction as the first turn event, after the stream subscription.
  checkAdapterPrompt(system, body.initial_events)
  expect(body.resources).toEqual([
    expect.objectContaining({ type: 'github_repository', checkout: { type: 'commit', sha } }),
  ])
  const resource = body.resources[0]
  expect(resource).not.toHaveProperty('authorization_token')
  expect(resource.url.replace(/\.git$/, '')).toBe(repoUrl)
  const output = await resolveRecap(skills, repositories.get(repoUrl + '@' + sha))
  if (withRecap && !output) throw new Error('Missing recap at the requested commit')
  if (!withRecap) expect(output).toBeUndefined()
  return output
}

function isPromptEvent(payload: { events: { content?: { text?: string }[] }[] }) {
  return payload.events[0]?.content?.[0]?.text === prompt
}

function errorReceipt(payload: unknown) {
  expect(payload).toEqual({
    events: [{ ...receipt, is_error: true, content: [text('Channel publication failed.')] }],
  })
  return 'error-receipt'
}

function acceptedEvent(raw: string, publicationError: boolean) {
  const payload = JSON.parse(raw)
  const type = payload.events?.[0]?.type
  if (type === 'user.message') {
    if (isPromptEvent(payload)) return 'prompt'
    expect(payload).toEqual({ events: [message] })
    return 'input'
  }
  if (type === 'user.interrupt') return 'interrupt'
  const failed = publicationError && errorReceipt(payload)
  if (failed) return failed
  return okReceipt(payload)
}

function okReceipt(payload: { events?: { is_error?: boolean }[] }) {
  const expected =
    payload.events?.[0]?.is_error === false ? { ...receipt, is_error: false } : receipt
  expect(payload).toEqual({ events: [expected] })
  return 'receipt'
}

function streamReply(output: string) {
  const frames = [
    {
      type: 'agent.custom_tool_use',
      id: receipt.custom_tool_use_id,
      name: tool.name,
      input,
      evaluated_permission: 'allow',
    },
    { type: 'agent.message', content: [text(output)] },
    { type: 'session.status_idle', stop_reason: { type: 'end_turn' }, stop_details: null },
  ]
  return new Response(
    frames
      .map((frame, i) => {
        const event = { id: 'event-' + i, processed_at: '2026-12-11T00:00:00Z', ...frame }
        return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
      })
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

function checkHeaders(init: FetchInit) {
  const headers = new Headers(init.headers)
  expect(['2026-10-21', '2023-06-01']).toContain(headers.get('anthropic-version'))
  if (init.method === 'POST' && init.body !== undefined) {
    expect(headers.get('content-type')?.split(';')[0]).toBe('application/json')
  }
  expect(headers.get('anthropic-beta')?.split(',')).toContain('managed-agents-2026-04-01')
  if (headers.has('x-api-key')) expect(headers.get('x-api-key')).toBe('service-secret')
  else expect(headers.get('authorization')).toBe('Bearer service-secret')
}

function managedTransport(publicationError = false, withTool = true) {
  const accepted: string[] = []
  let output: string | undefined
  async function dispatch(url: string, init: FetchInit = {}): Promise<Response> {
    checkHeaders(init)
    if (init.method === 'GET' && url.includes('session.error'))
      return Response.json({ data: [], next_page: null })
    switch (`${init.method} ${url}`) {
      case 'POST ' + origin + '/v1/sessions':
        output = await checkCreate(init.body ?? '{}', { withTool })
        accepted.push('open')
        return Response.json({ id: session })
      case 'POST ' + origin + events:
        accepted.push(acceptedEvent(init.body ?? '{}', publicationError))
        return Response.json({})
      case 'GET ' + origin + events + '/stream':
        expect(init.body).toBeUndefined()
        accepted.push('stream')
        if (!output) throw new Error('Stream opened before recap was available')
        return streamReply(output)
      default:
        return Response.json({ error: 'unknown SDK route' }, { status: 404 })
    }
  }
  const fetch: FetchLike = async (url, init) => dispatch(url, init)
  return { accepted, dispatch, fetch }
}

function pinnedClient(dispatch: (url: string, init: FetchInit) => Promise<Response>) {
  return new Anthropic({
    baseURL: origin,
    apiKey: 'service-secret',
    maxRetries: 0,
    fetch: async (url, init) =>
      dispatch(String(url), {
        method: init?.method ?? 'GET',
        headers: Object.fromEntries(new Headers(init?.headers)),
        ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      }),
  })
}

function initialEventExamples(instruction: string) {
  const outcome = {
    type: 'user.define_outcome',
    description: instruction,
    rubric: { type: 'text', content: 'Check the summary' },
  }
  const messageWith = (...content: unknown[]) => ({ type: 'user.message', content })
  const note = { type: 'text', text: instruction }
  const file = { type: 'file', file_id: 'file_fixture' }
  const url = { type: 'url', url: 'https://fixture.test/input' }
  const encoded = { type: 'base64', media_type: 'image/png', data: 'aGk=' }
  const valid = [
    [outcome],
    [{ ...outcome, rubric: { type: 'text', content: 'x'.repeat(262144) } }],
    [{ ...outcome, rubric: file, max_iterations: null }],
    [{ ...outcome, max_iterations: 20 }],
    Array.from({ length: 50 }, () => messageWith(note)),
    [
      messageWith(
        note,
        { type: 'redacted' },
        { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'fixture' } },
      ),
    ],
    ...['image', 'document'].flatMap(type =>
      [
        file,
        url,
        { ...encoded, media_type: type === 'image' ? 'image/png' : 'application/pdf' },
      ].map(source => [messageWith(note, { type, source })]),
    ),
  ]
  const invalid = [
    [outcome, messageWith(note, { type: 'image' })],
    [{ ...outcome, rubric: { type: 'text', content: 'x'.repeat(262145) } }],
    [messageWith({ type: 'image' })],
    [messageWith({ type: 'document' })],
    [
      messageWith({
        type: 'image',
        source: { type: 'text', media_type: 'text/plain', data: 'hi' },
      }),
    ],
    [messageWith({ type: 'document', source: { type: 'file' } })],
    [messageWith({ type: 'image', source: { type: 'url', url: 7 } })],
    [messageWith({ type: 'document', source: { ...encoded, data: false } })],
    [messageWith({ type: 'text', text: 7 })],
    [messageWith({ type: 'unknown' })],
    [{ ...outcome, rubric: {} }],
    [{ ...outcome, rubric: { type: 'text' } }],
    [{ ...outcome, rubric: { type: 'file', file_id: 7 } }],
    [{ ...outcome, description: 7 }],
    [{ ...outcome, max_iterations: 21 }],
    [{ ...outcome, max_iterations: 1.5 }],
    Array.from({ length: 51 }, () => messageWith(note)),
  ]
  return { valid, invalid }
}

describe('repository memory tool surfaces', () => {
  it.each([true, false])(
    'initial-events-session checks SDK event variants with tool=%s',
    async withTool => {
      const transport = managedTransport(false, withTool)
      const client = pinnedClient(transport.dispatch)
      const agent = { ...openBody.agent, tools: withTool ? [tool] : [] }
      const { valid, invalid } = initialEventExamples(prompt)
      const create = (initial_events: unknown, system: string | null) =>
        client.beta.sessions.create({
          ...openBody,
          agent: { ...agent, system },
          initial_events,
        } as SessionCreateParams)
      for (const events of valid)
        await expect(create(events, null)).resolves.toMatchObject({ id: session })
      for (const events of invalid) await expect(create(events, prompt)).rejects.toThrow()
      expect(transport.accepted).toHaveLength(valid.length)
    },
  )

  it.each([true, false])(
    'create-field-types checks each supplied SDK field with tool=%s',
    async withTool => {
      const transport = managedTransport(false, withTool)
      const client = pinnedClient(transport.dispatch)
      const agent = { ...openBody.agent, tools: withTool ? [tool] : [] }
      const cap = { type: 'limit', max_list_cost: { currency: 'USD', amount: '2500' } }
      const model = 'claude-sonnet-4-6'
      const server = { type: 'url', name: 'fixture', url: 'https://fixture.test/mcp' }
      const system = prompt.padEnd(100_000, 'x')
      const overrides = (fields: Record<string, unknown>) => ({ agent: { ...agent, ...fields } })
      const pairs = [
        [{ title: 'recap' }, { title: 7 }],
        [{ budget: cap }, { budget: '2500' }],
        [{ budget: cap }, { budget: { ...cap, max_list_cost: { currency: 'USD', amount: 25 } } }],
        [overrides({ model }), overrides({ model: 7 })],
        [overrides({ model: { id: model } }), overrides({ model: { id: 7 } })],
        [overrides({ mcp_servers: [] }), overrides({ mcp_servers: 7 })],
        [overrides({ mcp_servers: [server] }), overrides({ mcp_servers: [{ ...server, url: 7 }] })],
        [overrides({}), overrides({ unknown_override: true })],
        [overrides({ system }), overrides({ system: system + 'x' })],
      ]
      const create = (fields: Record<string, unknown>) =>
        client.beta.sessions.create({ ...openBody, agent, ...fields })
      await expect(create({ title: null })).resolves.toMatchObject({ id: session })
      for (const [valid, invalid] of pairs) {
        await expect(create(valid!)).resolves.toMatchObject({ id: session })
        await expect(create(invalid!)).rejects.toThrow()
      }
      expect(transport.accepted).toHaveLength(pairs.length + 1)
    },
  )

  it.each([true, false])('registered-skill-requires-checkout with tool=%s', async withTool => {
    const body = {
      ...openBody,
      agent: {
        ...openBody.agent,
        tools: withTool ? [tool] : [],
        skills: [{ type: 'custom', skill_id: registeredRecapId }],
      },
      resources: openBody.resources.map(resource => ({
        ...resource,
        checkout: { type: 'commit', sha: emptyCommit },
      })),
    } satisfies SessionCreateParams
    const create = (repositories: typeof snapshots) =>
      pinnedClient(async (_url, init) => {
        const output = await checkCreate(init.body!, { repositories, withTool, sha: emptyCommit })
        expect(output).toBe('Done from the registered recap v1')
        return Response.json({ id: session })
      }).beta.sessions.create(body)
    await expect(create(snapshots)).resolves.toMatchObject({ id: session })
    await expect(create(new Map())).rejects.toThrow()
  })

  it.each([true, false])(
    'coordinator broadcasts only on an explicit tool call (called=%s)',
    async called => {
      const text = (value: string) => ({ type: 'text', text: value })
      const payloads: { tools?: unknown }[] = []
      const deps = await setup(async (url, init) => {
        if (String(url).endsWith('/count_tokens')) return Response.json({ input_tokens: 10 })
        payloads.push(JSON.parse(String(init?.body)))
        const content =
          payloads.length === 1
            ? [text('{"verdict":"answerable","confidence":"high"}')]
            : called
              ? [{ type: 'tool_use', name: 'propose_memory', input, id: '1' }]
              : [text('A normal answer')]
        return Response.json({ content, usage: { input_tokens: 10, output_tokens: 5 } })
      })
      await handleMention(deps, makeChannelMessage({ threadTs: '123.000001' }))
      expect(payloads[0]?.tools).toBeUndefined()
      expect(payloads[1]?.tools).toEqual([expect.objectContaining({ name: 'propose_memory' })])
      const proposals = deps.publisher.replies.filter(r => r.broadcast)
      expect(proposals).toHaveLength(called ? 1 : 0)
      if (called) expect(proposals[0]?.text).toContain(mention('U_HUMAN'))
      else expect(deps.publisher.replies.map(r => r.text)).toEqual(['A normal answer'])
    },
  )

  it('coordinator returns the tool_result and posts the model answer generated after the call', async () => {
    const bodies: { messages: { role: string; content: unknown }[] }[] = []
    const deps = await setup(async (url, init) => {
      if (String(url).endsWith('/count_tokens')) return Response.json({ input_tokens: 10 })
      bodies.push(JSON.parse(String(init?.body)))
      const content =
        bodies.length === 1
          ? [{ type: 'text', text: '{"verdict":"answerable","confidence":"high"}' }]
          : bodies.length === 2
            ? [{ type: 'tool_use', name: 'propose_memory', input, id: 'tu_1' }]
            : [{ type: 'text', text: 'Proposed it for review.' }]
      return Response.json({ content, usage: { input_tokens: 10, output_tokens: 5 } })
    })
    await handleMention(deps, makeChannelMessage({ threadTs: '123.000001' }))
    expect(bodies).toHaveLength(3)
    const last = bodies[2]!.messages
    expect(last.map(m => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(last[2]!.content).toEqual([
      expect.objectContaining({ type: 'tool_result', tool_use_id: 'tu_1' }),
    ])
    expect(deps.publisher.replies.map(r => r.text).join('\n')).toContain('Proposed it for review.')
  })

  it('http-sdk-control wire-headers accepts the installed client create, send, stream and receipt requests', async () => {
    const transport = managedTransport()
    const client = pinnedClient(transport.dispatch)
    const created = await client.beta.sessions.create(openBody)
    await client.beta.sessions.events.send(created.id, { events: [message] })
    const stream = await client.beta.sessions.events.stream(created.id)
    for await (const event of stream) {
      if (event.type === 'agent.custom_tool_use') {
        await client.beta.sessions.events.send(created.id, {
          events: [{ ...receipt, custom_tool_use_id: event.id }],
        })
      }
    }
    expect(transport.accepted).toEqual(['open', 'input', 'stream', 'receipt'])
  })

  it('session-handle compares invalid handles and a single encoded segment with the installed client', async () => {
    const urls: string[] = []
    const client = pinnedClient(async url => {
      urls.push(url)
      return Response.json({})
    })
    const send = async (id: string) => client.beta.sessions.events.send(id, { events: [message] })
    for (const id of ['', '.', '..']) await expect(send(id)).rejects.toThrow()
    expect(urls).toEqual([])
    await send('returned/id?#')
    expect(urls).toEqual([origin + '/v1/sessions/returned%2Fid%3F%23/events'])
  })

  it('wire-headers rejects a pinned SDK JSON request stripped of its content type', async () => {
    const transport = managedTransport()
    const client = pinnedClient((url, init) => {
      const headers = new Headers(init.headers)
      headers.delete('content-type')
      return transport.dispatch(url, { ...init, headers: Object.fromEntries(headers) })
    })
    await expect(client.beta.sessions.create(openBody)).rejects.toThrow()
    expect(transport.accepted).toEqual([])
  })

  it.each([true, false])(
    'create-schema credential-exclusion checks SDK requests with tool=%s',
    async withTool => {
      const transport = managedTransport(false, withTool)
      const client = pinnedClient(transport.dispatch)
      const agent = { ...openBody.agent, version: 1, tools: withTool ? [tool] : [], skills: [] }
      const body = {
        ...openBody,
        agent,
        metadata: { note: 'fixture' },
        initial_events: [],
      } satisfies SessionCreateParams
      const create = (params: SessionCreateParams) => client.beta.sessions.create(params)
      await expect(create(body)).resolves.toMatchObject({ id: session })
      const initial_events = [{ type: 'user.message' as const, content: [text(prompt)] }]
      await expect(
        create({ ...body, agent: { ...agent, system: null }, initial_events }),
      ).resolves.toMatchObject({ id: session })
      await expect(
        create({ ...body, metadata: { note: 7 } } as unknown as SessionCreateParams),
      ).rejects.toThrow()
      await expect(
        create({ ...body, initial_events: {} } as unknown as SessionCreateParams),
      ).rejects.toThrow()
      for (const invalid of [{ tools: null }, { skills: {} }, { system: 7 }, { version: '1' }]) {
        await expect(
          create({
            ...body,
            agent: { ...agent, ...invalid },
            initial_events,
          } as SessionCreateParams),
        ).rejects.toThrow()
      }
      await expect(
        create({ ...body, metadata: { note: prompt }, agent: { ...agent, system: null } }),
      ).rejects.toThrow()
      const resources = openBody.resources.map(resource => ({
        ...resource,
        authorization_token: 'fixture-only-token',
      }))
      await expect(create({ ...body, resources })).rejects.toThrow()
      expect(transport.accepted).toEqual(['open', 'open'])
    },
  )

  it.each([
    { withRecap: true, withTool: false, sha: commit },
    { withRecap: false, withTool: true, sha: emptyCommit },
  ])(
    'mounted-skills accepts independently selected recap=$withRecap and tool=$withTool',
    async options => {
      const client = pinnedClient(async (_url, init) => {
        await checkCreate(init.body!, options)
        return Response.json({ id: session })
      })
      const body = {
        ...openBody,
        agent: { ...openBody.agent, tools: options.withTool ? [tool] : [] },
        resources: openBody.resources.map(resource => ({
          ...resource,
          checkout: { type: 'commit' as const, sha: options.sha },
        })),
      } satisfies SessionCreateParams
      await expect(client.beta.sessions.create(body)).resolves.toMatchObject({ id: session })
      await expect(
        client.beta.sessions.create({
          ...body,
          agent: { ...body.agent, tools: options.withTool ? [] : [tool] },
        }),
      ).rejects.toThrow()
      if (!options.withRecap) {
        await expect(
          client.beta.sessions.create({
            ...body,
            agent: {
              ...body.agent,
              skills: [{ type: 'custom', skill_id: registeredRecapId, version: '1' }],
            },
          }),
        ).rejects.toThrow()
      }
    },
  )

  it('mounted-skills resolves registered version 1 and rejects malformed references', async () => {
    const body = (skills: unknown) =>
      JSON.stringify({ ...openBody, agent: { ...openBody.agent, skills } })
    const ref = { type: 'custom', skill_id: registeredRecapId }
    const versioned = {
      ...openBody,
      agent: { ...openBody.agent, skills: [{ ...ref, type: 'custom', version: '1' }] },
    } satisfies SessionCreateParams
    await expect(checkCreate(JSON.stringify(versioned))).resolves.toBe(
      'Done from the registered recap v1',
    )
    for (const skills of [
      {},
      null,
      [null],
      [{ ...ref, version: 1 }],
      [{ ...ref, type: 'anthropic' }],
    ]) {
      await expect(checkCreate(body(skills))).rejects.toThrow()
    }
  })

  it.each([
    { withRecap: true, withTool: false, sha: commit },
    { withRecap: false, withTool: true, sha: emptyCommit },
  ])(
    'mount-tool-combinations wire request with recap=$withRecap and tool=$withTool',
    async options => {
      const reader = snapshots.get(repoUrl + '@' + options.sha)!
      const { runnable } = await loadSkills(reader)
      let opened = false
      const sdk = new AnthropicManagedAgentsSdk({
        ...ids,
        apiKey: 'service-secret',
        baseUrl: origin,
        fetch: async (url, init) => {
          if (init?.method === 'GET' && String(url).includes('session.error'))
            return Response.json({ data: [], next_page: null })
          if (init?.method === 'GET')
            return new Response(
              'data: {"type":"session.status_idle","stop_reason":{"type":"end_turn"}}\n\n',
            )
          if (String(url).endsWith('/events')) return Response.json({})
          await checkCreate(init?.body ?? '{}', options)
          expect(url).toBe(origin + '/v1/sessions')
          opened = true
          return Response.json({ id: session })
        },
      })
      const provider = new ManagedAgentsSandboxProvider({
        sdk,
        resolveMount: async () => ({
          commit: options.sha,
          skills: runnable.map(skill => skill.name),
        }),
      })
      const { jobId } = await provider.startJob({
        channelId: 'C1',
        repo: 'foomakers/foo-tag',
        prompt,
        ...(options.withTool ? { proposeMemory: async () => 'posted' as const } : {}),
      })
      const seen = []
      for await (const event of provider.events(jobId)) seen.push(event)
      expect(opened).toBe(true)
      expect(seen).toEqual([{ type: 'completed', jobId }])
    },
  )

  it('mounted-skills resolves recap through the selected checkout or its registered skill ID', async () => {
    const withSkills = (skill_id: string) =>
      JSON.stringify({
        ...openBody,
        agent: { ...openBody.agent, skills: [{ type: 'custom', skill_id }] },
      })
    const other = new InMemoryCloneSkillReader({
      '.agents/skills': { other: manifest.replace('name: recap', 'name: other') },
    })
    const wrongSnapshot = new Map([[repoUrl + '@' + commit, other]])
    await expect(checkCreate(JSON.stringify(openBody))).resolves.toBe(
      'Done from the pinned recap manifest',
    )
    await expect(
      checkCreate(JSON.stringify(openBody), { repositories: wrongSnapshot }),
    ).rejects.toThrow('Missing recap')
    await expect(
      checkCreate(withSkills(registeredRecapId), { repositories: wrongSnapshot }),
    ).resolves.toBe('Done from the registered recap v1')
    await expect(checkCreate(withSkills('skill_01Other'))).rejects.toThrow()
  })

  it('publication-result observes the failed publication and its only outgoing result independently of session creation routes', async () => {
    const deps = await setup()
    // Count failed attempts too. FakeConversationPublisher retains successful replies only.
    const publish = vi.spyOn(deps.publisher, 'publishInThread')
    deps.publisher.nextError = new Error('Slack unavailable')
    const requests: { url: string; init: FetchInit | undefined }[] = []
    const sdk = new AnthropicManagedAgentsSdk({
      ...ids,
      apiKey: 'service-secret',
      baseUrl: origin,
      fetch: async (url, init) => {
        requests.push({ url, init })
        if (requests.length === 1) return Response.json({ id: session })
        if (init?.method === 'GET' && url.includes('session.error'))
          return Response.json({ data: [], next_page: null })
        if (init?.method === 'GET') return streamReply('after the tool')
        return Response.json({})
      },
    })
    const provider = new ManagedAgentsSandboxProvider({
      sdk,
      resolveMount: async () => ({ commit, skills: ['recap'] }),
    })
    const source = { channelId: 'C_FOO_TAG', threadTs: '123.000001', authorId: 'U_HUMAN' }
    const result = await new SandboxSkillExecutor(provider).run({
      ...source,
      repo: 'foomakers/foo-tag',
      skill: 'recap',
      input: '',
      grants: { connectors: [], levels: [] },
      proposeMemory: proposal => deps.memory.propose(source, proposal),
    })
    expect(result.status).toBe('failed')
    expect(publish.mock.calls).toEqual([
      [
        expect.objectContaining({
          broadcast: true,
          channelId: source.channelId,
          threadTs: source.threadTs,
        }),
      ],
    ])
    expect(deps.publisher.replies).toEqual([])
    expect(requests.slice(1).map(request => request.init?.method)).toEqual([
      'GET',
      'GET',
      'POST',
      'POST',
      'POST', // interrupt: the run ended without a terminal status, so it is closed
    ])
    const post = requests.at(-2)!
    expect(post.url).toBe(origin + events)
    expect(acceptedEvent(post.init?.body ?? '{}', true)).toBe('error-receipt')
  })

  it('publication-result returns one error to the streamed call when publication fails', async () => {
    const { transport, deps, publish } = await runSkill(true)
    expect(publish.mock.calls.filter(([reply]) => reply.broadcast)).toHaveLength(1)
    expect(deps.publisher.replies.filter(reply => reply.broadcast)).toEqual([])
    expect(transport.accepted.filter(event => event.endsWith('receipt'))).toEqual(['error-receipt'])
  })

  it('package-export loads the source adapter and provider in the session test process', async () => {
    const source = await import('../../../execution/src/index.js')
    expect(AnthropicManagedAgentsSdk).toBe(source.AnthropicManagedAgentsSdk)
    expect(ManagedAgentsSandboxProvider).toBe(source.ManagedAgentsSandboxProvider)
  })

  it('session-stop captures the pinned client interrupt separately from archive', async () => {
    const calls: { url: string; init: FetchInit }[] = []
    const client = pinnedClient(async (url, init) => {
      calls.push({ url, init })
      return Response.json({})
    })
    await client.beta.sessions.events.send(session, { events: [{ type: 'user.interrupt' }] })
    await client.beta.sessions.archive(session)
    expect(calls.map(call => [call.init.method, call.url])).toEqual([
      ['POST', origin + events],
      ['POST', origin + '/v1/sessions/' + session + '/archive'],
    ])
    expect(JSON.parse(calls[0]?.init.body ?? '{}')).toEqual({
      events: [{ type: 'user.interrupt' }],
    })
  })

  it('http-lifecycle executes a managed skill in the originating thread and sends its result back', async () => {
    const { transport, deps } = await runSkill(false)
    expect(transport.accepted[0]).toBe('open')
    expect(transport.accepted.at(-1)).toBe('receipt')
    expect([...transport.accepted].sort()).toEqual(['input', 'open', 'prompt', 'receipt', 'stream'])
    expect(deps.publisher.replies.at(-1)?.text).toContain('Done from the pinned recap manifest')
    expect(deps.publisher.replies.filter(r => r.broadcast)).toEqual([
      {
        channelId: 'C_FOO_TAG',
        threadTs: '123.000001',
        broadcast: true,
        text: expect.stringContaining(mention('U_HUMAN')),
      },
    ])
  })
})

async function runSkill(publicationError: boolean) {
  const transport = managedTransport(publicationError)
  const sdk = new AnthropicManagedAgentsSdk({
    ...ids,
    apiKey: 'service-secret',
    baseUrl: origin,
    // The fake agent answers as soon as its stream opens; let the startup input have its turn first.
    fetch: async (url, init) => {
      const response = await transport.fetch(url, init)
      if (init?.method !== 'GET' || !url.endsWith('/stream') || !response.body) return response
      const frames = response.body
      const afterInput = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let i = 0; i < 100 && !transport.accepted.includes('input'); i++)
            await new Promise(resolve => setImmediate(resolve))
          for await (const chunk of frames) controller.enqueue(chunk)
          controller.close()
        },
      })
      return new Response(afterInput, { headers: response.headers })
    },
  })
  const skills = await loadSkills(checkout)
  const executor = new SandboxSkillExecutor(
    new ManagedAgentsSandboxProvider({
      sdk,
      resolveMount: async () => ({ commit, skills: skills.runnable.map(skill => skill.name) }),
    }),
  )
  const deps = await setup()
  // Count failed attempts too. FakeConversationPublisher retains successful replies only.
  const publish = vi.spyOn(deps.publisher, 'publishInThread')
  if (publicationError) deps.publisher.nextError = new Error('Slack unavailable')
  await handleMention(
    { ...deps, commands: { skills, admission: await testAdmission(deps.publisher, executor) } },
    makeChannelMessage({ text: 'run recap: summarize changes', threadTs: '123.000001' }),
  )
  return { transport, deps, publish }
}
