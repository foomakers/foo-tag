import { describe, expect, it, vi } from 'vitest'
import type { OperationsBootDeps } from '../operations.js'

/** F1 (#33): the service boot runs write recovery + reconcile with production REST connectors. */
const h = vi.hoisted(() => ({
  order: [] as string[],
  boot: [] as unknown[],
  config: {
    slack: {
      botToken: 'xoxb-test',
      appToken: 'xapp-test',
      signingSecret: 'secret-test',
      botUserId: 'U_BOT',
      botName: 'learnn-tag',
    },
    channel: { botUserId: 'U_BOT', botName: 'learnn-tag' },
    anthropic: { apiKey: 'sk-test', model: 'claude-test' },
    channels: [
      { channelId: 'C_LEARNN_TAG', repo: 'learnn-com/learnn-tag', allowlist: [], admins: [] },
    ],
    github: { token: 'ghp-test' },
    dbPath: ':memory:',
    commandAllowlist: [],
  },
}))

vi.mock('@learnn/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/shared')>()
  return { ...actual, loadConfig: () => h.config as ReturnType<typeof actual.loadConfig> }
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
    vi.unstubAllEnvs()
  })
})
