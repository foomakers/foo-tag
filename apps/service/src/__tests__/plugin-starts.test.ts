import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import { AnthropicManagedAgentsSdk, type SessionDefinition } from '@learnn/execution'
import { RealAnthropicClient } from '@learnn/session'
import { FakeSkillExecutor, scriptCoordinator } from '@learnn/session/test-utils'
import { createLogger, plainText, type AgentId } from '@learnn/shared'
import {
  FakeConversationPublisher,
  FakeQuestionPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'

const channelId = 'C_MANY'
const threadTs = '1700000000.000100'
const commit = 'a'.repeat(40)
const repo = 'acme/skills'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const skill = (name: string, version?: string) => ({
  ...{ name, description: name, dir: `p/skills/${name}`, tree: commit, connectors: [], levels: [] },
  ...(version && { managed: { skillId: `id-${name}`, version } }),
})
const resolved = (name: string, version?: string) => ({
  ...{ repo, commit, plugin: 'flow', name, dir: `p/skills/${name}` },
  ...(version && { managed: { skillId: `id-${name}`, version } }),
})

/** `flow` is on in the channel, with one skill ready, one not registered and one the repository has. */
async function wire(agent: AgentId) {
  for (const name of ['SANDBOX_PROVIDER', 'ANTHROPIC_AGENT_ID', 'ANTHROPIC_ENVIRONMENT_ID'])
    vi.stubEnv(name, undefined)
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const ports = sqlitePorts(db)
  const config = makeTestConfig({
    github: { app: { id: '1', privateKey: 'fixture' } },
    commandAllowlist: ['U_HUMAN'],
    channels: [{ channelId, allowlist: ['U_HUMAN'], admins: [] }],
  })
  const environment = { id: 'e1', name: 'E', agent, provider: 'anthropic' as const }
  const { model } = config.anthropic
  if (agent === 'claude-code') {
    const image = 'foo-claude-code:2.1.358'
    await ports.config.putAgent({ id: agent, image, state: 'active', default: false }, undefined)
  }
  await ports.config.putEnvironment({ ...environment, model, setupScript: '', variables: [] })
  await ports.config.setOrgDefaultEnvironment('e1')
  await ports.config.putChannelDefaults({ channelId, repos: ['org/web'], defaultRepo: 'org/web' })
  const skills = [skill('notes', 'skver_1'), skill('flagged'), skill('refine', 'skver_9')]
  await ports.config.putMarketplace({
    ...{ repo, commit, revision: 1, plugins: [{ name: 'flow', skills, errors: [] }] },
  })
  const enable = (scope: 'off' | string[]) =>
    ports.config.putPluginEnablement({ repo, plugin: 'flow', scope })
  await enable([channelId])
  const coordinator = scriptCoordinator({
    verdict: { verdict: 'needs-sandbox', confidence: 'high' },
  })
  vi.spyOn(RealAnthropicClient.prototype, 'complete').mockImplementation(
    coordinator.complete.bind(coordinator),
  )
  const opened: SessionDefinition[] = []
  vi.spyOn(AnthropicManagedAgentsSdk.prototype, 'openSession').mockImplementation(async d => {
    opened.push(d)
    throw new Error('enough')
  })
  const publisher = new FakeConversationPublisher()
  const slack = recordingProgress()
  const client = {
    publisher: Object.assign(new FakeQuestionPublisher(), {
      addReaction: async () => {},
      publishInThread: publisher.publishInThread.bind(publisher),
    }),
    progress: slack.progress,
  }
  const runner = new FakeSkillExecutor(() => ({ status: 'stopped', output: '' }))
  const conversation = vi.fn(async () => true)
  const frontmatter = { name: 'refine', description: 'x', connectors: [], levels: [] }
  const core = await compose(config, createLogger('silent'), routeChat({ slack: client }), {
    env: { ANTHROPIC_AGENT_ID: 'agent', ANTHROPIC_ENVIRONMENT_ID: 'env' },
    handoff: { skill: runner, conversation },
    githubTokens: new FakeInstallationTokenProvider({ ok: true, value: 'fixture' }),
    storage: () => ({ ports, dataDir: '/tmp' }),
    checkout: async () => ({
      commit: 'b'.repeat(40),
      skills: { runnable: [{ name: 'refine', path: 'SKILL.md', frontmatter }], errors: [] },
      githubTracker: false,
      adoption: '',
    }),
    recovery: false,
  })
  let n = 0
  const say = (text: string) =>
    core.dispatch(
      makeChannelMessage({
        ...{ channelId, threadTs, text, addressed: true },
        ...{ eventId: `Ev-${++n}`, ts: `1700000001.00000${n}` },
      }),
    )
  const said = () => plainText(publisher.replies.map(r => r.text).join('\n'))
  return { say, said, opened, runner, conversation, enable }
}

const LEFT_OUT = '`flagged` of `flow` (acme/skills)'

describe('plugin skills on Managed Agents (AC3)', () => {
  it.each(['fix the login', 'run refine: #7', 'run notes: go'])(
    '%s starts with the pinned versions; the skill without one is named in the thread',
    async text => {
      const { say, said, opened } = await wire('managed-agents')
      await say(text)
      expect(opened.map(d => d.agent.pluginSkills)).toEqual([
        [{ skillId: 'id-notes', version: 'skver_1' }],
      ])
      expect(opened[0]?.agent.skills).toEqual(['refine'])
      expect(said()).toContain(LEFT_OUT)
    },
  )

  it('does not start to run a skill that is not registered', async () => {
    const { say, said, opened } = await wire('managed-agents')
    await say('run flagged: go')
    expect(opened).toEqual([])
    expect(said()).toContain(LEFT_OUT)
  })

  it('a plugin switched off leaves the repository skills only', async () => {
    const { say, said, opened, enable } = await wire('managed-agents')
    await enable('off')
    await say('fix the login')
    expect(opened[0]?.agent).not.toHaveProperty('pluginSkills')
    expect(said()).not.toContain('flow')
  })
})

describe('plugin skills handed to the runner (AC3)', () => {
  const plugins = [resolved('notes', 'skver_1'), resolved('flagged')]

  it('travel with a request that needs code and with a skill', async () => {
    const { say, said, runner, conversation } = await wire('pi')
    await say('fix the login')
    expect(conversation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ plugins }))
    await say('run flagged: go')
    expect(runner.invocations).toMatchObject([{ skill: 'flagged', plugin: 'flow', plugins }])
    // Only Managed Agents needs a registered version.
    expect(said()).not.toContain(LEFT_OUT)
  })

  it('hands Claude Code conversations and repository skills over without channel plugins', async () => {
    const { say, runner, conversation } = await wire('claude-code')
    const snapshot = { agent: 'claude-code' }
    await say('fix the login')
    expect(conversation.mock.calls).toMatchObject([[{ snapshot }]])
    expect(conversation).not.toHaveBeenCalledWith(
      expect.objectContaining({ plugins: expect.anything() }),
    )
    await say('run refine: #7')
    expect(runner.invocations).toMatchObject([{ skill: 'refine', start: { snapshot } }])
    expect(runner.invocations[0]).not.toHaveProperty('plugin')
    expect(runner.invocations[0]).not.toHaveProperty('plugins')
  })

  it('refuses an explicit plugin skill on Claude Code before dispatch', async () => {
    const { say, said, runner, conversation, opened } = await wire('claude-code')
    await say('run notes: go')
    expect(said()).toContain("Skill `notes` isn't available")
    expect(runner.invocations).toEqual([])
    expect(conversation).not.toHaveBeenCalled()
    expect(opened).toEqual([])
  })
})
