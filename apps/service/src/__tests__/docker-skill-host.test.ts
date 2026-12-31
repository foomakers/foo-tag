import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { loadSkillSnapshot } from '@learnn/execution'
import { FakeDockerRuntime } from '@learnn/execution/test-utils'
import { recordingLogger } from '@learnn/session/test-utils'
import {
  boundChannel,
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'

const host = vi.hoisted(() => ({ docker: undefined as FakeDockerRuntime | undefined }))
// Replace the host's Docker CLI boundary while keeping the lifecycle and pi RPC adapter real.
vi.mock('@learnn/execution', async importOriginal => ({
  ...(await importOriginal<typeof import('@learnn/execution')>()),
  NodeDockerRuntime: class {
    constructor() {
      return host.docker
    }
  },
}))

async function smokeRepo(repo: string) {
  const dir = await mkdtemp(join(tmpdir(), 'foo-tag-host-skill-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const url = pathToFileURL(dir).href
  const skill = join(dir, '.agents/skills/smoke')
  await mkdir(skill, { recursive: true })
  await writeFile(join(skill, 'SKILL.md'), '---\nname: smoke\ndescription: Smoke check\n---\n')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init', '-b', 'main')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'skill')
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file')
  vi.stubEnv('GIT_CONFIG_COUNT', '1')
  vi.stubEnv('GIT_CONFIG_KEY_0', `url.${url}.insteadOf`)
  vi.stubEnv('GIT_CONFIG_VALUE_0', `https://github.com/${repo}.git`)
  return url
}

it.each(['default', 'channel override'])(
  'starts Docker-pi as the %s and posts the skill result in its thread (#121)',
  async selection => {
    const message = makeChannelMessage({ addressed: true, text: 'run smoke: host check' })
    const image = 'learnn/pi:1.4.0'
    const env: NodeJS.ProcessEnv = {
      PI_IMAGE: image,
      SANDBOX_PROVIDER: selection === 'default' ? 'docker-pi' : 'managed-agents',
      ...(selection === 'channel override' && {
        SANDBOX_CHANNEL_PROVIDERS: JSON.stringify({ [message.channelId]: 'docker-pi' }),
      }),
    }
    const base = makeTestConfig()
    const binding = boundChannel(base)
    const config = makeTestConfig({
      channels: [{ ...binding, allowlist: [message.userId] }],
      commandAllowlist: [message.userId],
      github: {},
      piImage: image,
    })
    const { ports, close } = openSqliteStorage()
    const docker = new FakeDockerRuntime()
    host.docker = docker
    const fetch = vi.fn(async () => {
      throw new Error('Unexpected network call')
    })
    vi.stubGlobal('fetch', fetch)
    onTestFinished(async () => {
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
      await close()
    })
    const url = await smokeRepo(binding.repo!)
    const { logger, errors } = recordingLogger()
    const publisher = new FakeConversationPublisher()
    const { progress } = recordingProgress()
    const service = await compose(config, logger, routeChat({ slack: { publisher, progress } }), {
      env,
      storage: () => ({ ports, dataDir: tmpdir() }),
      checkout: () => loadSkillSnapshot(url),
      recovery: false,
    })
    expect(errors.map(({ obj }) => obj['event'])).not.toContain('sandbox.unavailable')
    expect(docker.created).toHaveLength(0)

    const running = service.dispatch(message, async () => {})
    try {
      const pi = await vi.waitFor(
        () => {
          expect(docker.created).toHaveLength(1)
          const rpc = docker.pis.get(docker.created[0]!.id)!
          expect(rpc.commands).toEqual([
            { type: 'prompt', message: 'Run the repository skill "smoke".' },
            { type: 'follow_up', message: 'host check' },
          ])
          return rpc
        },
        { timeout: 4_000 },
      )
      pi.settle()
    } catch (error) {
      for (const pi of docker.pis.values()) pi.crash()
      throw error
    } finally {
      await running
    }

    expect(docker.created[0]?.args).toContain(image)
    expect(publisher.replies.filter(reply => reply.text.includes('echo: host check'))).toEqual([
      expect.objectContaining({ channelId: message.channelId, threadTs: message.ts }),
    ])
    expect(fetch).not.toHaveBeenCalled()
  },
)
