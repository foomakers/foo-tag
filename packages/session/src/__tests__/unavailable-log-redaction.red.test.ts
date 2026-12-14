import { describe, it, expect } from 'vitest'
import type {
  BacklogIssue,
  ConnectorRead,
  GitHubBacklogApi,
  IssueFilter,
  RepoRef,
} from '@learnn/connectors'
import { answerBacklog, parseBacklogQuery } from '../backlog.js'

type LogEntry = { level: string; args: unknown[] }

const LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const

/** A logger spy standing in for the createLogger seam; records every level call. */
function makeLoggerSpy(): { entries: LogEntry[]; logger: Record<string, unknown> } {
  const entries: LogEntry[] = []
  const logger: Record<string, unknown> = {}
  for (const level of LEVELS) {
    logger[level] = (...args: unknown[]) => {
      entries.push({ level, args })
    }
  }
  logger['child'] = () => logger
  return { entries, logger }
}

/** A backlog seam whose every read fails with a typed `unavailable` + detail. */
function unavailableBacklog(detail: string): GitHubBacklogApi {
  return {
    async listIssues(
      _repo: RepoRef,
      _filter?: IssueFilter,
    ): Promise<ConnectorRead<BacklogIssue[]>> {
      return { ok: false, reason: 'unavailable', detail }
    },
    async getIssue(_repo: RepoRef, _n: number): Promise<ConnectorRead<BacklogIssue | null>> {
      return { ok: false, reason: 'unavailable', detail }
    },
  }
}

/** A backlog seam that succeeds (control: no error path reached). */
function okBacklog(issues: BacklogIssue[]): GitHubBacklogApi {
  return {
    async listIssues(): Promise<ConnectorRead<BacklogIssue[]>> {
      return { ok: true, value: issues }
    },
    async getIssue(): Promise<ConnectorRead<BacklogIssue | null>> {
      return { ok: true, value: issues[0] ?? null }
    },
  }
}

function makeDeps(backlog: GitHubBacklogApi, logger: unknown) {
  return {
    backlog,
    repo: { owner: 'learnn-com', name: 'learnn-tag' } as RepoRef,
    botName: 'learnn-tag',
    logger,
  }
}

function dump(entries: LogEntry[]): string {
  return JSON.stringify(entries)
}

describe('answerBacklog connector-unavailable logging (r0-1)', () => {
  it('logs exactly one entry carrying the transport detail when the listing is unavailable', async () => {
    const { entries, logger } = makeLoggerSpy()
    const deps = makeDeps(unavailableBacklog('HTTP 503'), logger)
    const reply = await answerBacklog(deps, parseBacklogQuery('show open issues'))
    expect(entries).toHaveLength(1)
    expect(dump(entries)).toContain('HTTP 503')
    expect(reply).toContain("couldn't reach the backlog")
  })

  it('logs exactly one entry on the single-issue error branch', async () => {
    const { entries, logger } = makeLoggerSpy()
    const deps = makeDeps(unavailableBacklog('HTTP 401'), logger)
    const reply = await answerBacklog(deps, parseBacklogQuery('what is issue #12'))
    expect(entries).toHaveLength(1)
    expect(dump(entries)).toContain('HTTP 401')
    expect(reply).toContain("couldn't reach the backlog")
  })

  it('emits no log entry when the backlog read succeeds (control)', async () => {
    const { entries, logger } = makeLoggerSpy()
    const issues: BacklogIssue[] = [
      {
        number: 12,
        identifier: '12',
        title: 'Backlog answer',
        state: 'open',
        labels: ['P0'],
        url: 'u12',
      },
    ]
    const deps = makeDeps(okBacklog(issues), logger)
    const reply = await answerBacklog(deps, parseBacklogQuery('show open issues'))
    expect(entries).toHaveLength(0)
    expect(reply).toContain('#12 — Backlog answer (open)')
  })

  it('never writes a bearer token or Authorization header into any emitted entry (redaction boundary)', async () => {
    const { entries, logger } = makeLoggerSpy()
    const deps = makeDeps(unavailableBacklog('HTTP 503 rate limited'), logger)
    await answerBacklog(deps, parseBacklogQuery('show open issues'))
    const serialized = dump(entries)
    expect(serialized).not.toMatch(/Bearer\s+\S+/i)
    expect(serialized).not.toContain('Authorization')
  })
})
