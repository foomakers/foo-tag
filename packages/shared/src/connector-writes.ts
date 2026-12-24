import type { CONNECTOR_PRESETS, ConnectorWriteTool } from './connector-config.js'

/** Read tool that finds what a write made; `{ref}` is where the operator's reference goes. */
type Args = NonNullable<ConnectorWriteTool['lookup']>['args']
const lookup = (tool: string, args: Args) => ({ lookup: { tool, args } })
const entity = (type: string) => lookup('RetrieveEntities', { entities: [{ type, id: '{ref}' }] })
const byId = (tool: string) => lookup(tool, { id: '{ref}' })

/** A catalog write; a call that sets one of `refusedArgs` is refused before it leaves. */
export type CatalogWriteTool = ConnectorWriteTool & { readonly refusedArgs?: readonly string[] }

/** Write tools of each catalog preset (the admin enables them one by one); no deletions. */
export const PRESET_WRITE_TOOLS: Record<
  (typeof CONNECTOR_PRESETS)[number],
  readonly CatalogWriteTool[]
> = {
  linear: [
    { name: 'CreateIssue', ...entity('Issue') },
    { name: 'UpdateIssue', ...entity('Issue') },
    { name: 'PostComment' },
    { name: 'CreateDocument', ...entity('Document') },
    { name: 'UpdateDocument', ...entity('Document') },
    { name: 'CreateProject', ...entity('Project') },
    { name: 'UpdateProject', ...entity('Project') },
  ],
  github: [
    { name: 'issue_write' },
    { name: 'add_issue_comment' },
    { name: 'update_issue_comment' },
    { name: 'create_pull_request' },
    { name: 'update_pull_request' },
  ],
  notion: [
    { name: 'notion-create-pages', ...byId('notion-fetch') },
    // The flag lets an update delete child pages and databases.
    {
      name: 'notion-update-page',
      refusedArgs: ['allow_deleting_content'],
      ...byId('notion-fetch'),
    },
    { name: 'notion-create-database', ...byId('notion-fetch') },
    { name: 'notion-create-comment' },
  ],
  posthog: [
    { name: 'annotation-create' },
    { name: 'annotations-partial-update', idempotent: true },
    { name: 'dashboard-create', ...byId('dashboard-get') },
    { name: 'dashboard-update', idempotent: true, ...byId('dashboard-get') },
    { name: 'insight-create', ...byId('insight-get') },
    { name: 'insight-update', idempotent: true, ...byId('insight-get') },
  ],
  // Its one write tool, stripe_api_write, also deletes.
  stripe: [],
}
