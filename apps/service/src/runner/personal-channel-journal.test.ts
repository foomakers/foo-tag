import { mkdtemp, mkdir, realpath, rm, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { FilePersonalChannelJournal, channelPrompt } from './personal-channel-journal.js'
import type { PersonalRequest } from './personal-request.js'
const request = (
  userId = 'alice',
  channelId = 'c',
  provider: 'claude-code' | 'codex' = 'claude-code',
): PersonalRequest => ({
  id: userId,
  teamId: 't',
  threadTs: userId,
  personal: {
    channelId,
    userId,
    accountId: userId,
    generation: 1,
    grantEpoch: 'initial',
    threadEpoch: 'initial',
    provider,
    repo: 'org/repo',
    prompt: 'prompt',
    until: 300000,
  },
})
async function fixture() {
  const root = await realpath(await mkdtemp('/tmp/ft-channel-')),
    journal = join(root, 'journal'),
    workspace = join(root, 'repo')
  await mkdir(journal, { mode: 0o700 })
  await mkdir(workspace, { mode: 0o700 })
  return { root, journal, workspace }
}
it('persists one workspace-bound history for different members/providers in the same channel; lock excludes another process', async () => {
  const f = await fixture()
  try {
    const journal = new FilePersonalChannelJournal(f.journal),
      other = new FilePersonalChannelJournal(f.journal)
    const a = await journal.acquire(request(), f.workspace)
    expect(a?.history).toEqual([])
    expect(await other.acquire(request('bob', 'c', 'codex'), f.workspace)).toBeUndefined()
    await a?.finish(true, { author: 'alice', prompt: 'first', answer: 'answer-A', completed: true })
    const b = await other.acquire(request('bob', 'c', 'codex'), f.workspace)
    expect(b?.history).toEqual([
      { author: 'alice', prompt: 'first', answer: 'answer-A', completed: true },
    ])
    expect(channelPrompt(b!.history, 'next')).toContain('answer-A')
    await b?.finish(true, { author: 'bob', prompt: 'next', answer: 'answer-B', completed: true })
    const otherWorkspace = join(f.root, 'other-repo')
    await mkdir(otherWorkspace, { mode: 0o700 })
    const c = await new FilePersonalChannelJournal(f.journal).acquire(
      request('eve', 'other'),
      otherWorkspace,
    )
    expect(c?.history).toEqual([])
    await c?.finish(true)
    const again = await journal.acquire(request('alice'), f.workspace)
    expect(again?.history).toHaveLength(2)
    await again?.finish(true)
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})
it('refuses workspace replacement and overlap, and retains an uncertain channel lock across restart', async () => {
  const f = await fixture()
  try {
    const journal = new FilePersonalChannelJournal(f.journal)
    await expect(journal.acquire(request(), f.root)).rejects.toThrow()
    const lease = await journal.acquire(request(), f.workspace)
    await lease?.finish(true, { author: 'a', prompt: 'q', answer: 'r', completed: true })
    await rename(f.workspace, join(f.root, 'old'))
    await mkdir(f.workspace, { mode: 0o700 })
    await expect(journal.acquire(request(), f.workspace)).rejects.toThrow(
      'Channel workspace/history binding refused',
    )
    await rm(f.workspace, { recursive: true })
    await rename(join(f.root, 'old'), f.workspace)
    const active = await journal.acquire(request(), f.workspace)
    await active?.finish(false)
    expect(
      await new FilePersonalChannelJournal(f.journal).acquire(
        request('bob', 'c', 'codex'),
        f.workspace,
      ),
    ).toBeUndefined()
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})
