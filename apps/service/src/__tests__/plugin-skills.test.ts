import { dirname } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { handleSkillCommand } from '@learnn/session'
import { FakeSkillExecutor, recordingLogger, RecordingPublisher } from '@learnn/session/test-utils'
import { makeTestConfig, withChannels } from '@learnn/shared/test-utils'
import { openTestDb, SqliteInputStore, sqlitePorts } from '@learnn/storage-sqlite'
import { plainText, type PluginScope } from '@learnn/shared'
import { startCommands, UNBOUND } from '../skills.js'

const commit = 'a'.repeat(40)
const own = {
  name: 'refine',
  path: '.agents/skills/refine/SKILL.md',
  frontmatter: { name: 'refine', description: 'refine', connectors: [], levels: [] },
}
const pluginSkill = (name: string) => ({
  ...{ name, description: name, dir: `p/skills/${name}`, tree: commit },
  ...{ connectors: [], levels: [] },
})

async function setup() {
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const ports = sqlitePorts(db)
  const executor = new FakeSkillExecutor()
  const publisher = new RecordingPublisher()
  const deps = {
    ...{ ports, dataDir: dirname(db.name), publisher, logger: recordingLogger().logger },
    ...withChannels(makeTestConfig()),
  }
  await ports.config.putMarketplace({
    ...{ repo: 'acme/skills', commit, revision: 1 },
    plugins: [{ name: 'flow', skills: [pluginSkill('notes'), pluginSkill('refine')], errors: [] }],
  })
  const skills = { runnable: [own], errors: [] }
  const { commandsFor } = await startCommands(deps, (_, repo) =>
    repo === deps.config.channels[0]!.repo ? { skills, executor } : UNBOUND,
  )
  const { channelId, repo = '' } = deps.config.channels[0]!
  const say = async (text: string, at = repo) => {
    const commands = { ...deps, ...commandsFor!(channelId), botName: 'tag' }
    const inputs = new SqliteInputStore(db)
    const ctx = { channelId, threadTs: '1.0', repo: at }
    await handleSkillCommand({ ...commands, inputs }, ctx, text)
    return plainText(publisher.replies.at(-1)?.text ?? '')
  }
  const enable = (scope: PluginScope) =>
    ports.config.putPluginEnablement({ repo: 'acme/skills', plugin: 'flow', scope })
  return { say, enable, executor, channelId }
}

it('`skills` and `run` follow the plugins on in the channel at each command', async () => {
  const { say, enable, executor, channelId } = await setup()
  expect(await say('skills')).not.toContain('notes')
  await enable([channelId])
  expect(await say('skills')).toMatch(/• `notes`[\s\S]*left out:\n• `refine` of `flow`/)
  await say('run notes: go')
  expect(executor.invocations.at(-1)).toMatchObject({ skill: 'notes', plugin: 'flow', input: 'go' })
  await say('run refine: #1')
  expect(executor.invocations.at(-1)).not.toHaveProperty('plugin')

  await enable(['C_OTHER'])
  expect(await say('skills')).not.toContain('notes')
  expect(await say('run notes: go')).toContain("isn't available")
  expect(executor.invocations).toHaveLength(2)
})

it('a repository the channel may not use gets no plugin skill', async () => {
  const { say, enable } = await setup()
  await enable('all')
  expect(await say('skills', 'org/other')).toContain('No runnable skills')
})
