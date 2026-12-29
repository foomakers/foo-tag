import { generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeConnectorsFromEnv } from '@learnn/connectors'
import type { OperationsBootDeps } from '../operations.js'

/** F1 (#33): the service boot runs write recovery + reconcile with production REST connectors. */
const h = vi.hoisted(() => ({
  order: [] as string[],
  boot: [] as unknown[],
  app: undefined as { id: string; privateKey: string } | undefined,
  config: {
    slack: {
      botToken: 'xoxb-test',
      appToken: 'xapp-test',
      signingSecret: 'secret-test',
      botUserId: 'U_BOT',
      botName: 'foo-tag',
    },
    channel: { botUserId: 'U_BOT', botName: 'foo-tag' },
    anthropic: { apiKey: 'sk-test', model: 'claude-test' },
    channels: [{ channelId: 'C_FOO_TAG', repo: 'foomakers/foo-tag', allowlist: [], admins: [] }],
    github: { token: 'ghp-test' },
    dbPath: ':memory:',
    commandAllowlist: [],
  },
}))

vi.mock('@learnn/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/shared')>()
  return {
    ...actual,
    loadConfig: () =>
      ({
        ...h.config,
        github: h.app ? { app: h.app } : h.config.github,
      }) as ReturnType<typeof actual.loadConfig>,
  }
})

vi.mock('@learnn/slack', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/slack')>()
  return {
    ...actual,
    createSlackApp: () => ({
      app: { start: async () => void h.order.push('slack.start') },
      publisher: { publishInThread: async () => undefined },
    }),
  }
})

vi.mock('../operations.js', () => ({
  bootOperations: async (deps: unknown) => {
    h.boot.push(deps)
    h.order.push('operations.boot')
    return { replayed: [], blocked: [], skipped: [] }
  },
}))

afterEach(() => {
  h.app = undefined
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('service boot wires operations recovery', () => {
  it('boots recovery + reconcile with REST write connectors before Slack starts', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp-test')
    vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-test')
    const { main } = await import('../main.js')
    // Importing the module starts the service; let that boot finish before the explicit one.
    await vi.waitFor(() => expect(h.order).toContain('slack.start'))
    h.order.length = 0
    h.boot.length = 0
    await main()
    expect(h.order).toEqual(['operations.boot', 'slack.start'])
    const deps = h.boot[0] as OperationsBootDeps
    expect(deps.connectorFor('issue.create')?.operations).toContain('issue.create')
    expect(deps.connectorFor('slack.post')?.keyless).toBe(true)
    expect(deps.connectorFor('unknown')).toBeUndefined()
  })

  it.each(['service boot', 'standalone recovery'])(
    '%s reconciles GitHub writes through the configured App even with a legacy token',
    async mode => {
      const { privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      })
      vi.stubEnv('GITHUB_TOKEN', 'legacy-recovery')
      const scope = { repositories: ['beta'], permissions: { issues: 'write' } }
      const calls: Request[] = []
      let mint: unknown
      const url = 'https://github.com/org/beta/issues/7'
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        calls.push(request)
        const { pathname } = new URL(request.url)
        if (pathname === '/repos/org/beta/installation') return Response.json({ id: 17 })
        if (pathname === '/app/installations/17/access_tokens') {
          mint = await request.json()
          return Response.json(
            {
              token: 'app-recovery',
              expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
              permissions: scope.permissions,
            },
            { status: 201 },
          )
        }
        if (pathname === '/repos/org/beta/issues') {
          return Response.json([{ body: '<!-- idempotency-key:retry -->', html_url: url }])
        }
        return Response.json({}, { status: 404 })
      })

      let connectorFor: OperationsBootDeps['connectorFor']
      if (mode === 'service boot') {
        h.app = { id: '123', privateKey }
        const { main } = await import('../main.js')
        await main()
        connectorFor = (h.boot.at(-1) as OperationsBootDeps).connectorFor
      } else {
        vi.stubEnv('GITHUB_APP_ID', '123')
        vi.stubEnv('GITHUB_APP_PRIVATE_KEY', privateKey.replaceAll('\n', '\\n'))
        connectorFor = writeConnectorsFromEnv(process.env, fetch)
      }
      await expect(
        connectorFor('issue.create')!.reconcile({
          op: 'issue.create',
          input: { repo: 'org/beta', body: 'Details' },
          idempotencyKey: 'retry',
        }),
      ).resolves.toEqual({ outcome: 'succeeded', externalRef: url })
      expect(mint).toEqual(scope)
      expect(calls.at(-1)?.headers.get('authorization')).toBe('Bearer app-recovery')
    },
  )
})
