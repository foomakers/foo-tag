import { describe, it, expect } from 'vitest'
import { InMemoryGitWorkspace } from './in-memory-git-workspace.js'

const HEAD = 'c0ffee0000000000000000000000000000000000'

describe('InMemoryGitWorkspace (fake)', () => {
  it('reports no local commit and reads nothing before a clone', async () => {
    const ws = new InMemoryGitWorkspace({ remoteHead: HEAD, files: { 'a.ts': '1' } })

    expect(await ws.localCommit()).toBeNull()
    expect(await ws.readFile('a.ts')).toBeNull()
  })

  it('exposes the remote head', async () => {
    const ws = new InMemoryGitWorkspace({ remoteHead: HEAD })

    expect(await ws.remoteHead()).toBe(HEAD)
  })

  it('refresh clones to the remote head and makes files readable', async () => {
    const ws = new InMemoryGitWorkspace({ remoteHead: HEAD, files: { 'a.ts': 'content' } })

    const commit = await ws.refresh()

    expect(commit).toBe(HEAD)
    expect(await ws.localCommit()).toBe(HEAD)
    expect(await ws.readFile('a.ts')).toBe('content')
    expect(ws.refreshCount).toBe(1)
  })

  it('returns null for a path absent from the repository', async () => {
    const ws = new InMemoryGitWorkspace({ remoteHead: HEAD, localCommit: HEAD, files: {} })

    expect(await ws.readFile('missing.ts')).toBeNull()
  })

  it('injects a remote-unreachable failure', async () => {
    const ws = new InMemoryGitWorkspace({ remoteHead: HEAD, failRemoteHead: true })

    await expect(ws.remoteHead()).rejects.toThrow('remote unreachable')
  })

  it('injects a clone/pull failure and leaves no local copy', async () => {
    const ws = new InMemoryGitWorkspace({ remoteHead: HEAD, failRefresh: true })

    await expect(ws.refresh()).rejects.toThrow('clone/pull failed')
    expect(await ws.localCommit()).toBeNull()
    expect(ws.refreshCount).toBe(1)
  })

  it('records every read path in order', async () => {
    const ws = new InMemoryGitWorkspace({ remoteHead: HEAD, localCommit: HEAD, files: {} })

    await ws.readFile('a.ts')
    await ws.readFile('b.ts')

    expect(ws.readPaths).toEqual(['a.ts', 'b.ts'])
  })
})
