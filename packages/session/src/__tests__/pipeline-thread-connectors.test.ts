import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { createLogger, type ProviderSettings, type ThreadSettings } from '@learnn/shared'
import {
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
  withChannels,
} from '@learnn/shared/test-utils'
import {
  collaborationStore,
  configStore,
  openTestDb,
  SqliteInputStore,
} from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { handleMention, type ConnectorTools, type MentionPipelineDeps } from '../pipeline.js'
import { FakeToolClient, isClassifyPrompt } from '../test-utils/index.js'

const channelId = 'C_CHAT_ONLY'
const thread = { teamId: 'T1', channelId, threadTs: '9.0' }
const settings: ProviderSettings = {
  models: [{ id: 'claude-a', provider: 'anthropic' }],
  defaultModel: 'claude-a',
}

/** Asks in a thread tuned to `saved`, in a channel that enables linear and stripe. */
async function ask(saved: ThreadSettings, during?: ThreadSettings) {
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const { threadSettings: threads } = collaborationStore(db)
  await threads.setThreadSettings(thread, saved)
  const callers: Parameters<ConnectorTools['toolsFor']>[0][] = []
  const anthropic = new FakeToolClient({ verdict: 'answerable', confidence: 'high' }, [])
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig({ channels: [{ channelId, allowlist: [], admins: [] }] })),
    allowlist: { isAllowed: () => true, isAdmin: () => false },
    inputs: new SqliteInputStore(db),
    anthropic,
    modelSettings: { settings, isOn: () => true, threads, channels: configStore(db) },
    publisher: new FakeConversationPublisher(),
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
    connectorTools: {
      enabledFor: async (_, selected) =>
        ['linear', 'stripe'].filter(id => !selected || selected.includes(id)),
      writesFor: async (_, selected) => {
        if (during) await threads.setThreadSettings(thread, during)
        const writes = { linear: 'linear.create_issue', stripe: 'stripe.refund' }
        return (['linear', 'stripe'] as const)
          .filter(id => !selected || selected.includes(id))
          .map(id => writes[id])
      },
      toolsFor: async caller => {
        callers.push(caller)
        return { tools: [], run: async () => ({ ok: true, content: '' }), uncertain: () => [] }
      },
    },
  }
  await handleMention(
    deps,
    makeChannelMessage({ channelId, threadTs: '9.0', text: 'Where is it?' }),
  )
  return { callers, triage: anthropic.prompts.find(isClassifyPrompt) ?? '' }
}

describe('Connectors of a tuned thread (AC3)', () => {
  it('counts on and calls only the selected ones', async () => {
    const { callers, triage } = await ask({ connectors: ['linear'] })
    expect(callers).toMatchObject([{ connectors: ['linear'] }])
    expect(triage).toContain('linear.create_issue')
    expect(triage).not.toMatch(/stripe/)
  })

  it('offers none when the thread deselected them all', async () => {
    const { callers, triage } = await ask({ connectors: [] })
    expect(callers).toEqual([])
    expect(triage).not.toMatch(/linear|stripe/)
  })

  it('keeps every enabled one without an override', async () => {
    const { callers, triage } = await ask({ model: 'claude-a' })
    expect(callers).toHaveLength(1)
    expect(callers[0]?.connectors).toBeUndefined()
    expect(triage).toMatch(/linear.*stripe/s)
  })

  it('does not change an answer already running', async () => {
    const { callers } = await ask({ connectors: ['linear'] }, { connectors: ['stripe'] })
    expect(callers).toMatchObject([{ connectors: ['linear'] }])
  })
})
