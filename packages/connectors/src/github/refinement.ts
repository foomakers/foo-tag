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
