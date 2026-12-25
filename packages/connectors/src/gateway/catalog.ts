import type { ConnectorDefinition } from '@learnn/shared'

export interface CatalogEntry {
  url: string
  headers?: Record<string, string>
  readTools: readonly string[]
  /** Replaces the read-only endpoint (headers entirely) once the admin enables a write. */
  write?: { url?: string; headers?: Record<string, string> }
  /** The server refuses static keys: never enabled, key never read. */
  oauthOnly?: boolean
}

type Preset = NonNullable<ConnectorDefinition['preset']>

/** Vendor MCP servers; every key is a bearer token. Read-only mode is requested where documented. */
export const CATALOG: Record<Preset, CatalogEntry> = {
  linear: {
    url: 'https://mcp.linear.app/mcp/readonly',
    write: { url: 'https://mcp.linear.app/mcp' },
    readTools: [
      'SearchEntities',
      'RetrieveEntities',
      'DescribeEntityTypes',
      'ListIssues',
      'ListProjects',
      'ListCycles',
      'ListDocuments',
      'ListTeams',
      'ListUsers',
      'QueryIssueActivity',
      'QueryProjectActivity',
    ],
  },
  github: {
    url: 'https://api.githubcopilot.com/mcp/',
    headers: { 'X-MCP-Readonly': 'true' },
    write: {},
    readTools: [
      'get_commit',
      'get_file_contents',
      'list_branches',
      'list_commits',
      'list_releases',
      'get_latest_release',
      'list_tags',
      'search_code',
      'search_repositories',
      'issue_read',
      'list_issues',
      'search_issues',
      'pull_request_read',
      'list_pull_requests',
      'search_pull_requests',
    ],
  },
  notion: {
    url: 'https://mcp.notion.com/mcp',
    readTools: [
      'notion-search',
      'notion-fetch',
      'notion-query-data-sources',
      'notion-get-comments',
      'notion-get-users',
      'notion-get-teams',
    ],
  },
  posthog: {
    url: 'https://mcp.posthog.com/mcp',
    headers: { 'x-posthog-read-only': 'true', 'x-posthog-mcp-mode': 'tools' },
    write: { headers: { 'x-posthog-mcp-mode': 'tools' } },
    readTools: [
      'insights-list',
      'insight-get',
      'dashboards-get-all',
      'dashboard-get',
      'execute-sql',
      'read-data-schema',
      'query-trends',
      'query-funnel',
      'experiment-list',
      'experiment-get',
      'cohorts-list',
      'annotations-list',
    ],
  },
  stripe: {
    url: 'https://mcp.stripe.com/',
    readTools: [
      'stripe_api_read',
      'stripe_api_search',
      'stripe_api_details',
      'get_stripe_account_info',
      'get_balance_summary',
      'search_stripe_documentation',
    ],
  },
}
