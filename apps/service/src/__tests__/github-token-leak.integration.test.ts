import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import { DockerPiSandboxProvider } from '@learnn/execution'
import { RealAnthropicClient } from '@learnn/session'
import { scriptCoordinator } from '@learnn/session/test-utils'
import { createLogger } from '@learnn/shared'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'
import { cloneUrlFor, githubTokensFor } from '../github-access.js'
import { startCommands } from '../skills.js'
import { slackClient, telegramClient } from './chat-clients.js'

const REPO = 'org/web'
const legacy = 'ghp_' + 'L'.repeat(36)
const app = 'ghs_' + 'A'.repeat(36)

/** The GitHub settings and the grants of each way to authenticate. */
const modes = [
  ['legacy token', legacy, { token: legacy }, undefined],
  [
    'App token',
    app,
    { app: { id: '1', privateKey: 'fixture' } },
    new FakeInstallationTokenProvider({ ok: true, value: app }),
  ],
] as const

/** Every form in which the credential could show up. */
const forms = (token: string) => [
  token,
  'x-access-token',
  Buffer.from(`x-access-token:${token}`).toString('base64'),
]

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

/** docker-pi on this host, with every clone of the repository failing locally. */
async function failingClones() {
  const dir = await mkdtemp(join(tmpdir(), 'token-leak-'))
  const socket = join(dir, 'proxy.sock')
  const server = createServer().listen(socket)
  await once(server, 'listening')
  onTestFinished(async () => {
    server.close()
    await rm(dir, { recursive: true, force: true })
  })
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file')
  vi.stubEnv('GIT_CONFIG_COUNT', '1')
  vi.stubEnv('GIT_CONFIG_KEY_0', `url.${pathToFileURL(join(dir, 'missing')).href}.insteadOf`)
  vi.stubEnv('GIT_CONFIG_VALUE_0', `https://github.com/${REPO}.git`)
  vi.stubEnv('SANDBOX_PROVIDER', 'docker-pi')
  vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', undefined)
  vi.stubEnv('PI_IMAGE', 'learnn/pi:1.4.0')
  vi.stubEnv('PI_CREDENTIAL_PROXY_SOCKET', socket)
}

function setup(github: (typeof modes)[number][2]) {
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const ports = sqlitePorts(db)
  const lines: string[] = []
  const logger = createLogger('trace', { write: (line: string) => void lines.push(line) })
  const config = makeTestConfig({
    github,
    commandAllowlist: ['U1HUMAN', '7'],
    channels: [
      { channelId: 'C_FOO_TAG', repo: REPO, allowlist: ['U1HUMAN'], admins: [] },
      { channelId: '-100123', repo: REPO, allowlist: ['7'], admins: [] },
    ],
  })
  return { config, ports, lines, logger }
}

describe.each(modes)('a failed clone with the %s', (_, token, github, githubTokens) => {
  it('starts from a clone URL that carries the token', async () => {
    const { config } = setup(github)
    const url = await cloneUrlFor(config, githubTokens ?? githubTokensFor(config))(REPO)
    expect(url).toBe(`https://x-access-token:${token}@github.com/${REPO}.git`)
  })

  it('keeps it out of the startup error and the logs', async () => {
    await failingClones()
    const { config, ports, lines, logger } = setup(github)
    const publisher = slackClient(ports).chat.slack!.publisher
    const error: unknown = await startCommands({
      ...{ config, ports, publisher, logger, dataDir: tmpdir() },
      ...(githubTokens && { githubTokens }),
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    logger.error({ err: error }, 'startup failed')
    const seen = inspect(error, { depth: null, showHidden: true }) + lines.join('')
    for (const form of forms(token)) expect(seen).not.toContain(form)
  })

  it('keeps it out of the logs and of every Slack and Telegram message', async () => {
    await failingClones()
    const { config, ports, lines, logger } = setup(github)
    const coordinator = scriptCoordinator({
      verdict: { verdict: 'needs-sandbox', confidence: 'high' },
    })
    vi.spyOn(RealAnthropicClient.prototype, 'complete').mockImplementation(
      coordinator.complete.bind(coordinator),
    )
    const startJob = vi.spyOn(DockerPiSandboxProvider.prototype, 'startJob')
    const frontmatter = { name: 'refine', description: 'x', connectors: [], levels: [] }
    const clients = [slackClient(ports), telegramClient(ports, logger)]
    const chat = Object.assign({}, ...clients.map(c => c.chat))
    const core = await compose(config, logger, routeChat(chat), {
      ...(githubTokens && { githubTokens }),
      storage: () => ({ ports, dataDir: tmpdir() }),
      checkout: async () => ({
        commit: 'a'.repeat(40),
        skills: { runnable: [{ name: 'refine', path: 'SKILL.md', frontmatter }], errors: [] },
        githubTracker: true,
        adoption: '',
      }),
      recovery: false,
    })
    for (const client of clients) {
      await client.send(core.dispatch, 1, 'fix the login')
      await client.send(core.dispatch, 2, 'run refine: #7')
    }
    await vi.waitFor(() => expect(startJob.mock.settledResults).toHaveLength(4))
    for (const { type, value } of startJob.mock.settledResults) {
      expect(type).toBe('rejected')
      expect(String(value)).toContain('Cannot prepare the skill workspace')
    }
    await vi.waitFor(() => {
      for (const client of clients) expect(client.texts().length).toBeGreaterThanOrEqual(2)
    })
    const errors = startJob.mock.settledResults.map(r => inspect(r.value, { depth: null }))
    const seen = [...errors, ...lines, ...clients.flatMap(c => c.texts())].join('\n')
    for (const form of forms(token)) expect(seen).not.toContain(form)
  })
})
