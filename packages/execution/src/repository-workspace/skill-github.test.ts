import { expect, it } from 'vitest'
import { loadSkillSnapshotFromGitHub, type GitHubFetch } from './skill-github.js'

const SHA = 'a'.repeat(40)
const manifest = (name: string) => `---\nname: ${name}\ndescription: ${name} skill\n---\n`

/** A repository served through the contents API: path → file text; `dirs` are directory listings. */
function api(
  files: Record<string, string>,
  dirs: Record<string, { name: string; type: string }[]>,
) {
  const calls: { url: string; headers: Record<string, string> }[] = []
  const fetch: GitHubFetch = async (url, init) => {
    calls.push({ url, headers: init.headers })
    const { pathname, searchParams } = new URL(url)
    const ok = (body: unknown) => ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => String(body),
    })
    const missing = { ok: false, status: 404, json: async () => ({}), text: async () => '' }
    if (pathname === '/repos/o/r') return ok({ default_branch: 'trunk' })
    if (pathname === '/repos/o/r/commits/trunk') return ok({ sha: SHA })
    const path = pathname.replace('/repos/o/r/contents/', '')
    expect(searchParams.get('ref')).toBe(SHA)
    if (path in dirs) return ok(dirs[path])
    return path in files ? ok(files[path]) : missing
  }
  return { fetch, calls }
}

it('loads the catalogue through the GitHub API, pinned to the head commit, without git', async () => {
  const { fetch, calls } = api(
    {
      '.agents/skills/refine/SKILL.md': manifest('refine'),
      '.agents/skills/broken/SKILL.md': 'invalid',
    },
    {
      '.agents/skills': [
        { name: 'refine', type: 'dir' },
        { name: 'broken', type: 'dir' },
        { name: 'alias', type: 'symlink' },
        { name: 'README.md', type: 'file' },
      ],
    },
  )
  const { commit, branch, skills } = await loadSkillSnapshotFromGitHub({
    repo: 'o/r',
    token: 'ghp_secret',
    fetch,
  })
  expect(commit).toBe(SHA)
  expect(branch).toBe('trunk')
  expect(skills.runnable.map(s => s.name)).toEqual(['refine'])
  expect(skills.errors.map(e => e.skill)).toEqual(['broken'])
  expect(calls.every(c => c.headers['authorization'] === 'Bearer ghp_secret')).toBe(true)
})

it('treats a missing skills root as an empty catalogue', async () => {
  const { fetch } = api({}, {})
  const { skills } = await loadSkillSnapshotFromGitHub({ repo: 'o/r', fetch })
  expect(skills.runnable).toEqual([])
})

it('fails without leaking the token when the repository cannot be read', async () => {
  const fetch: GitHubFetch = async () => ({
    ok: false,
    status: 401,
    json: async () => ({}),
    text: async () => 'bad credentials ghp_secret',
  })
  const failure = loadSkillSnapshotFromGitHub({ repo: 'o/r', token: 'ghp_secret', fetch })
  await expect(failure).rejects.toThrow('Cannot read the bound repository for skills')
  await expect(failure).rejects.not.toThrow(/ghp_secret/)
})

it('reads the adoption the tracker declaration comes from; absent adoption declares nothing', async () => {
  const adoption = '## Project Management\n\n- GitHub Issues is adopted for project management\n'
  const present = api({ '.pair/adoption/tech/way-of-working.md': adoption }, {})
  const snapshot = await loadSkillSnapshotFromGitHub({ repo: 'o/r', fetch: present.fetch })
  expect(snapshot.githubTracker).toBe(true)
  expect(snapshot.adoption).toBe(adoption)
  const absent = await loadSkillSnapshotFromGitHub({ repo: 'o/r', fetch: api({}, {}).fetch })
  expect(absent).toMatchObject({ githubTracker: false, adoption: '' })
})
