import { describe, expect, it } from 'vitest'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import {
  completeRepository,
  REPOSITORY_CANCEL,
  REPOSITORY_CONFIRM,
  repositoryQuestion,
} from './repository-question.js'

const thread = { teamId: 'T', channelId: 'C', threadTs: '1.0' }

function setup(over: { allowed?: string[]; denied?: string } = {}) {
  const { questions, threadSettings } = openSqliteStorage().ports.collaboration
  const deps = {
    threads: threadSettings,
    repositories: async () => ({ allowed: over.allowed ?? ['org/web'] }),
    access: async () => over.denied,
  }
  const answer = async (actorId: string, option: string, admins: string[] = []) => {
    const asked = await questions.raise({
      ...repositoryQuestion({ ...thread, userId: 'U1' }, 'org/web'),
      expiresAt: Date.now() + 60_000,
    })
    return questions.answer(asked.id, { actorId, option, actionKey: 'k' }, admins)
  }
  const confirm = async (option: string) => {
    const outcome = await answer('U1', option)
    if (outcome.kind !== 'closed') throw new Error(outcome.kind)
    return completeRepository(deps, outcome.question)
  }
  const saved = () => threadSettings.getThreadSettings(thread)
  return { answer, confirm, saved, threads: threadSettings }
}

describe('repository question', () => {
  it('names the proposed repository and offers two buttons', () => {
    expect(repositoryQuestion({ ...thread, userId: 'U1' }, 'org/web')).toMatchObject({
      requesterId: 'U1',
      prompt: expect.stringContaining('org/web'),
      options: [REPOSITORY_CONFIRM, REPOSITORY_CANCEL],
    })
  })

  it('says which name is not allowed, and how to keep it in the request', () => {
    const { prompt } = repositoryQuestion({ ...thread, userId: 'U1' }, 'org/web', 'auth/login')
    expect(prompt).toMatch(/`auth\/login` is not an allowed.*Use `org\/web`.*again.*`org\/web`/s)
  })

  it.each([
    ['the requester', 'U1', 'closed'],
    ['a channel admin', 'U_ADMIN', 'closed'],
    ['anyone else', 'U9', 'refused'],
  ])('%s: %s → %s', async (_, actor, kind) => {
    const { answer } = setup()
    expect((await answer(actor, REPOSITORY_CONFIRM, ['U_ADMIN'])).kind).toBe(kind)
  })

  it('confirmed: the thread uses it', async () => {
    const { confirm, saved } = setup()
    expect(await confirm(REPOSITORY_CONFIRM)).toContain('`org/web`')
    expect(await saved()).toEqual({ repo: 'org/web' })
  })

  it('declined: nothing is set', async () => {
    const { confirm, saved } = setup()
    expect(await confirm(REPOSITORY_CANCEL)).toMatch(/nothing/i)
    expect(await saved()).toEqual({})
  })

  it('no longer allowed: refused with the allowed ones, nothing set', async () => {
    const { confirm, saved } = setup({ allowed: ['org/api'] })
    expect(await confirm(REPOSITORY_CONFIRM)).toMatch(/not .*allowed.*`org\/api`/s)
    expect(await saved()).toEqual({})
  })

  it('without App access: the fix, nothing set', async () => {
    const { confirm, saved } = setup({ denied: 'Install the App at https://…' })
    expect(await confirm(REPOSITORY_CONFIRM)).toBe('Install the App at https://…')
    expect(await saved()).toEqual({})
  })

  it('once the sandbox exists the thread keeps its repository', async () => {
    const { confirm, saved, threads } = setup()
    await threads.lockRepository(thread, 'org/api')
    expect(await confirm(REPOSITORY_CONFIRM)).toMatch(/`org\/api`.*new thread/s)
    expect(await saved()).toEqual({ repo: 'org/api', repoLocked: true })
  })
})
