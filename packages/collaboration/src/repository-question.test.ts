import { describe, expect, it } from 'vitest'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import {
  completeRepository,
  REPOSITORY_CANCEL,
  REPOSITORY_CONFIRM,
  repositoryQuestion,
} from './repository-question.js'

const thread = { teamId: 'T', channelId: 'C', threadTs: '1.0' }
const asker = { ...thread, userId: 'U1', ts: '1.1' }
const message = { ...thread, messageTs: '1.1', userId: 'U1' }

function setup(over: { allowed?: string[]; denied?: string } = {}) {
  const { questions, threadSettings, inputs } = openSqliteStorage().ports.collaboration
  const deps = {
    inputs,
    threads: threadSettings,
    repositories: async () => ({ allowed: over.allowed ?? ['org/web'] }),
    access: async () => over.denied,
  }
  const answer = async (actorId: string, option: string, admins: string[] = []) => {
    const asked = await questions.raise({
      ...repositoryQuestion(asker, 'org/web'),
      expiresAt: Date.now() + 60_000,
    })
    return questions.answer(asked.id, { actorId, option, actionKey: 'k' }, admins)
  }
  const confirm = async (option: string) => {
    const outcome = await answer('U1', option)
    if (outcome.kind !== 'closed') throw new Error(outcome.kind)
    return completeRepository(deps, outcome.question)
  }
  const send = () =>
    inputs.register({
      ...{ ...thread, eventId: 'Ev', text: 'fix auth/login', authorId: 'U1' },
      ...{ eventTs: '1.1', messageTs: '1.1', addressed: true },
    })
  const saved = () => threadSettings.getThreadSettings(thread)
  return { answer, confirm, saved, send, inputs, threads: threadSettings }
}

describe('repository question', () => {
  it('names the proposed repository and offers two buttons', () => {
    expect(repositoryQuestion(asker, 'org/web')).toMatchObject({
      action: 'select-repository:1.1',
      requesterId: 'U1',
      prompt: expect.stringContaining('org/web'),
      options: [REPOSITORY_CONFIRM, REPOSITORY_CANCEL],
    })
  })

  it('says which name is not allowed, and that the request waits', () => {
    const { prompt } = repositoryQuestion(asker, 'org/web', 'auth/login')
    expect(prompt).toMatch(
      /`auth\/login` is not an allowed.*Use `org\/web`.*starts once you confirm/s,
    )
  })

  it.each([
    ['the requester', 'U1', 'closed'],
    ['a channel admin', 'U_ADMIN', 'closed'],
    ['anyone else', 'U9', 'refused'],
  ])('%s: %s → %s', async (_, actor, kind) => {
    const { answer } = setup()
    expect((await answer(actor, REPOSITORY_CONFIRM, ['U_ADMIN'])).kind).toBe(kind)
  })

  it('confirmed: the thread uses it and the held request runs, once', async () => {
    const { confirm, saved, send, inputs } = setup()
    await send()
    expect(await confirm(REPOSITORY_CONFIRM)).toEqual({
      text: 'This thread uses `org/web`.',
      request: {
        ...{ ...asker, eventId: 'Ev:confirmed', text: 'fix auth/login' },
        ...{ addressed: true, repositoryConfirmed: true },
      },
    })
    expect(await saved()).toEqual({ repo: 'org/web' })
    expect(await inputs.findByMessageTs(message)).toBeUndefined()
  })

  it('confirmed after an edit: the latest text runs', async () => {
    const { confirm, send, inputs } = setup()
    await send()
    await inputs.edit({ ...message, editedTs: '2.0' }, 'fix auth/logout')
    expect(await confirm(REPOSITORY_CONFIRM)).toMatchObject({
      request: { text: 'fix auth/logout' },
    })
  })

  it('confirmed after its request was deleted: the thread uses it, nothing runs', async () => {
    const { confirm, saved, send, inputs } = setup()
    await send()
    await inputs.remove(message)
    expect(await confirm(REPOSITORY_CONFIRM)).toEqual({
      text: 'This thread uses `org/web`. Send your request again to start.',
    })
    expect(await saved()).toEqual({ repo: 'org/web' })
  })

  it('declined: nothing is set', async () => {
    const { confirm, saved } = setup()
    expect(await confirm(REPOSITORY_CANCEL)).toEqual({ text: expect.stringMatching(/nothing/i) })
    expect(await saved()).toEqual({})
  })

  it('no longer allowed: refused with the allowed ones, nothing set', async () => {
    const { confirm, saved } = setup({ allowed: ['org/api'] })
    expect(await confirm(REPOSITORY_CONFIRM)).toEqual({
      text: expect.stringMatching(/not .*allowed.*`org\/api`/s),
    })
    expect(await saved()).toEqual({})
  })

  it('without App access: the fix, nothing set', async () => {
    const { confirm, saved } = setup({ denied: 'Install the App at https://…' })
    expect(await confirm(REPOSITORY_CONFIRM)).toEqual({ text: 'Install the App at https://…' })
    expect(await saved()).toEqual({})
  })

  it('once the sandbox exists the thread keeps its repository', async () => {
    const { confirm, saved, threads } = setup()
    await threads.lockRepository(thread, 'org/api')
    expect(await confirm(REPOSITORY_CONFIRM)).toEqual({
      text: expect.stringMatching(/`org\/api`.*new thread/s),
    })
    expect(await saved()).toEqual({ repo: 'org/api', repoLocked: true })
  })

  it('a sandbox created meanwhile on the confirmed repository: the held request runs', async () => {
    const { confirm, send, threads } = setup()
    await send()
    await threads.lockRepository(thread, 'org/web')
    expect(await confirm(REPOSITORY_CONFIRM)).toMatchObject({ request: { userId: 'U1' } })
  })
})
