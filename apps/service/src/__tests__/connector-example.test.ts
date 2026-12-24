import { FakeMcpServer, textResult } from '@learnn/connectors/test-utils'
import { setTariff } from '@learnn/session'
import { isClassifyPrompt } from '@learnn/session/test-utils'
import { createLogger, loadConfig } from '@learnn/shared'
import { FakeConversationPublisher, makeChannelMessage } from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { expect, it, onTestFinished, vi } from 'vitest'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'

const KEY = 'sentinel-key-value'
const placeholders = {
  '<chat channel id>': 'C_CHAT',
  '<admin member id>': 'UADMIN',
  '<member id>': 'UALEX',
  '<read-only Linear API key>': KEY,
  '<Linear API key that can create issues>': KEY,
}
const pages = [
  'README.md',
  'docs/runbook-onboarding.md',
  'apps/website/content/docs/operations/configuration.mdx',
]

/** The nth Connector example a page shows, with its placeholders filled in. */
function example(page: string, nth = 0) {
  const text = readFileSync(new URL(`../../../../${page}`, import.meta.url), 'utf8')
  const block = [...text.matchAll(/```dotenv\n(FOO_TAG_CONNECTORS=[^`]+)```/g)][nth]?.[1] ?? ''
  return parseEnv(
    Object.entries(placeholders).reduce((env, [from, to]) => env.replaceAll(from, to), block),
  )
}

/** Asks for the tool the question needs, then repeats the result it was given. */
function modelText(content: unknown) {
  if (typeof content !== 'string')
    return { type: 'text', text: (content as { content: string }[])[0]!.content }
  if (isClassifyPrompt(content))
    return { type: 'text', text: '{"verdict":"answerable","confidence":"high"}' }
  const verb = /Delete|Create/.exec(content)?.[0]
  const name = verb ? `linear__${verb}Issue` : 'linear__ListIssues'
  return { type: 'tool_use', id: 't1', name, input: {} }
}

async function replay(env: NodeJS.Dict<string>) {
  const config = loadConfig({
    SLACK_BOT_TOKEN: 'xoxb-1',
    SLACK_APP_TOKEN: 'xapp-1',
    SLACK_SIGNING_SECRET: 'sign-1',
    SLACK_BOT_USER_ID: 'U_BOT',
    SLACK_BOT_NAME: 'foo-tag',
    ANTHROPIC_API_KEY: 'sk-1',
    ANTHROPIC_MODEL: 'claude-x',
    DB_PATH: '/tmp/x.db',
    ...env,
  })
  const db = openTestDb()
  const ports = sqlitePorts(db)
  await setTariff(ports.session, config.anthropic.model, {
    inputMicroPerToken: 1,
    outputMicroPerToken: 1,
  })
  const server = new FakeMcpServer({
    tools: [
      { name: 'ListIssues' },
      { name: 'SearchEntities' },
      { name: 'DeleteIssue' },
      { name: 'CreateIssue' },
    ],
    onCall: () => textResult('ENG-7 Export fails on empty reports\nENG-9 Update the login copy'),
    override: {},
  })
  const sent: string[] = []
  // The SDK and the gateway both use the global fetch; nothing else in the service is replaced.
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
    if (String(input).startsWith('https://mcp.linear.app/')) return server.fetch(input, init)
    if (String(input).endsWith('/count_tokens')) return Response.json({ input_tokens: 10 })
    sent.push(String(init.body))
    const { messages } = JSON.parse(String(init.body)) as { messages: { content: unknown }[] }
    const usage = { input_tokens: 10, output_tokens: 2 }
    return Response.json({ content: [modelText(messages.at(-1)!.content)], usage })
  })
  onTestFinished(() => {
    vi.unstubAllGlobals()
    db.close()
  })
  const logger = createLogger('trace', { write: line => void sent.push(line) })
  const publisher = new FakeConversationPublisher()
  const chat = { publisher, progress: recordingProgress().progress }
  const core = await compose(config, logger, routeChat({ slack: chat, telegram: chat } as never), {
    storage: () => ({ ports, dataDir: '/tmp' }),
    runtime: { skills: { runnable: [], errors: [] }, executor: { run: vi.fn() } },
    recovery: false,
    connectorKey: ref => env[ref],
  })
  let count = 0
  const ask = async (text: string, threadTs?: string) => {
    const n = (count += 1)
    const event = makeChannelMessage({
      channelId: 'C_CHAT',
      userId: 'UALEX',
      text,
      eventId: `Ev${n}`,
      ts: `${n}.0`,
      ...(threadTs && { threadTs }),
    })
    await core.dispatch(event, async () => {})
    return publisher.replies.at(-1)?.text
  }
  return { ask, server, sent, publisher, ports, audit: ports.connectors.audit }
}

it.each(pages)('the Connector example in %s answers, denies and revokes as described', async p => {
  const s = await replay(example(p))
  expect(s.sent.join()).toContain('"msg":"connector enabled"')

  expect(await s.ask('Which issues are open in ENG?')).toContain('ENG-7')
  expect(await s.ask('Delete ENG-7')).toContain('linear__DeleteIssue is not available')
  s.server.options.override!['tools/call'] = () => new Response(null, { status: 401 })
  expect(await s.ask('Which issues are open in ENG?')).toContain('connector linear failed')
  expect(await s.ask('Which issues are open in ENG?')).toContain('it needs a new key')

  expect((await s.audit.list()).map(r => [r.tool, r.outcome])).toEqual([
    ['ListIssues', 'ok'],
    ['DeleteIssue', 'rejected-grant'],
    ['ListIssues', 'upstream-error'],
    ['ListIssues', 'rejected-no-key'],
  ])
  expect(s.server.calls).toEqual(['ListIssues', 'ListIssues'])
  expect([...s.sent, ...s.publisher.replies.map(r => r.text)].join()).not.toContain(KEY)
})

it('a channel without the Connector id reads nothing', async () => {
  const env = example('README.md')
  const channels = env['FOO_TAG_CHANNELS']!.replace(',"connectors":["linear"]', '')
  const s = await replay({ ...env, FOO_TAG_CHANNELS: channels })
  await s.ask('Which issues are open in ENG?')
  expect(s.server.requests).toEqual([])
})

it.each(['README.md', 'apps/website/content/docs/operations/configuration.mdx'])(
  'the write example in %s records the write and never repeats an uncertain one',
  async p => {
    const s = await replay({ ...example(p), ...example(p, 1) })
    s.server.options.override!['tools/call'] = () => new Response(null, { status: 502 })
    const uncertain = expect.stringContaining('linear.CreateIssue')
    expect(await s.ask('Create an issue: export fails', '1.0')).toEqual(uncertain)
    expect(await s.ask('Create an issue: export fails', '1.0')).toEqual(uncertain)
    expect(s.server.calls).toEqual(['CreateIssue'])
    expect(await s.ports.integrity.getOperation(1)).toMatchObject({ state: 'uncertain' })
    expect((await s.audit.list()).map(r => r.outcome)).toEqual(['uncertain', 'not-sent'])
  },
)
