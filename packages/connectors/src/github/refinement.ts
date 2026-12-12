import { createHash } from 'node:crypto'

/** Match the credential proxy writer's updateIssue identity, including the exact refined body. */
export function refinementUpdate(repo: string, number: number, body: string) {
  const target = `${repo}#${number}`
  const hash = createHash('sha256').update(`updateIssue:${target}::${body}`).digest('hex')
  return {
    key: 'github:' + hash.slice(0, 32),
    target,
    number,
    url: `https://github.com/${repo}/issues/${number}`,
  }
}

export interface WrittenIssue {
  number: number
  url: string
}

/** Host side of the #29 proxy. The caller cannot select a repository or a different operation. */
export function githubIssueProxy(repo: string, token: string | undefined) {
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
  return {
    async updateIssue(number: number, body: string): Promise<WrittenIssue | undefined> {
      if (!token || !Number.isSafeInteger(number) || number < 1 || !body.trim()) return
      const endpoint = `https://api.github.com/repos/${repo}/issues/${number}`
      const url = `https://github.com/${repo}/issues/${number}`
      const options = { headers, redirect: 'error' as const, signal: AbortSignal.timeout(15000) }
      if (!(await canUpdate(endpoint, options, url, body))) return
      const response = await fetch(endpoint, {
        ...options,
        method: 'PATCH',
        body: JSON.stringify({ body }),
      })
      return confirmedIssue(response, number, url, body)
    },
  }
}

async function canUpdate(endpoint: string, options: RequestInit, url: string, body: string) {
  const current = await fetch(endpoint, options)
  if (!current.ok) return false
  const issue = await current.json()
  return (
    issue.state === 'open' && !issue.pull_request && issue.html_url === url && issue.body !== body
  )
}

async function confirmedIssue(response: Response, number: number, url: string, body: string) {
  if (response.status >= 400 && response.status < 500 && response.status !== 408) return
  if (!response.ok) throw new Error('Unconfirmed issue update')
  const result = await response.json()
  if (result.number !== number || result.html_url !== url || result.body !== body)
    throw new Error('Unconfirmed issue update')
  return { number, url }
}
