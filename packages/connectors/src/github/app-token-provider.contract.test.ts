import { describe, expect, it } from 'vitest'

const id = process.env['GITHUB_TEST_APP_ID'] ?? ''
const privateKey = (process.env['GITHUB_TEST_APP_PRIVATE_KEY'] ?? '').replaceAll('\\n', '\n')
const [owner = '', name = '', extra] = (process.env['GITHUB_TEST_APP_REPO'] ?? '').split('/')
const repo = { owner, name }

describe.skipIf(!id || !privateKey || !owner || !name || extra !== undefined)(
  'GitHubAppTokenProvider live contract',
  { timeout: 60_000 },
  () => {
    it('mints separate grants whose access is restricted to the configured repository', async () => {
      const { GitHubAppTokenProvider } = await import('./app-token-provider.js')
      const grants: Record<string, string>[] = []
      const trackingFetch: typeof fetch = async (input, init) => {
        const request = new Request(input, init)
        const response = await fetch(request)
        if (response.status === 201 && new URL(request.url).pathname.endsWith('/access_tokens')) {
          const body = (await response.clone().json()) as { permissions: Record<string, string> }
          delete body.permissions.metadata
          grants.push(body.permissions)
        }
        return response
      }
      const provider = new GitHubAppTokenProvider({ id, privateKey, fetch: trackingFetch })
      const distinctTokens = new Set<string>()

      for (const use of ['read', 'mount', 'issue-write'] as const) {
        const result = await provider.token(repo, use)
        expect(result.ok, `mint ${use}`).toBe(true)
        if (!result.ok) return
        distinctTokens.add(result.value)
        const response = await fetch(
          'https://api.github.com/installation/repositories?per_page=2',
          {
            headers: { authorization: `Bearer ${result.value}` },
          },
        )
        expect(response.status, `list repositories with ${use}`).toBe(200)
        const data = (await response.json()) as {
          total_count: number
          repositories: { full_name: string }[]
        }
        expect(data.total_count).toBe(1)
        expect(data.repositories.map(repository => repository.full_name.toLowerCase())).toEqual([
          `${owner}/${name}`.toLowerCase(),
        ])
      }

      expect(distinctTokens.size).toBe(3)
      expect(grants).toEqual([
        { contents: 'read', issues: 'read' },
        { contents: 'read' },
        { issues: 'write' },
      ])
    })
  },
)
