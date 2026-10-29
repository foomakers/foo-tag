import { describe, it, expect } from 'vitest'
import { RestGitHubBacklogApi } from '../github-backlog-rest.js'
import type { RepoRef } from '../github.js'

// Contract test against a REAL GitHub account (risk:red DoD gate of #12).
// Read-only: only `listIssues` / `getIssue`. Credentials come from the
// environment, never from the repository; without them the suite is skipped.
const token = process.env['GITHUB_TEST_TOKEN']
const target = process.env['GITHUB_TEST_REPO'] ?? ''
const [owner = '', name = ''] = target.split('/')
const repo: RepoRef = { owner, name }
const live = Boolean(token && owner && name)

// Live network + full pagination (the issues endpoint also pages through PRs): generous timeout.
describe.skipIf(!live)(
  'RestGitHubBacklogApi (contract against the real GitHub API)',
  { timeout: 120_000 },
  () => {
    const api = new RestGitHubBacklogApi({ token, perPage: 100 })

    it('lists issues (all states) with number/title/url/labels, pull requests excluded', async () => {
      const res = await api.listIssues(repo, { state: 'all' })
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.value.length).toBeGreaterThan(0)
      for (const issue of res.value) {
        expect(['open', 'closed']).toContain(issue.state)
        expect(Number.isInteger(issue.number)).toBe(true)
        expect(issue.title.length).toBeGreaterThan(0)
        expect(issue.url).toContain(`/${owner}/${name}/issues/${issue.number}`)
        expect(Array.isArray(issue.labels)).toBe(true)
      }
    })

    it('gets a listed issue by number with the same fields', async () => {
      const list = await api.listIssues(repo, { state: 'all' })
      if (!list.ok) throw new Error(list.detail ?? 'listIssues unavailable')
      const first = list.value[0]!
      const res = await api.getIssue(repo, first.number)
      expect(res).toEqual({ ok: true, value: first })
    })

    it('filters by state: an open listing holds only open issues', async () => {
      const res = await api.listIssues(repo, { state: 'open' })
      expect(res.ok).toBe(true)
      if (res.ok) for (const issue of res.value) expect(issue.state).toBe('open')
    })

    it('reports a missing issue as a grounded null, not a failure', async () => {
      const res = await api.getIssue(repo, 999_999_999)
      expect(res).toEqual({ ok: true, value: null })
    })

    it('reports a failure as unavailable, never a throw (bad token)', async () => {
      const bad = new RestGitHubBacklogApi({ token: 'invalid-token' })
      const res = await bad.listIssues(repo)
      expect(res.ok).toBe(false)
    })
  },
)
