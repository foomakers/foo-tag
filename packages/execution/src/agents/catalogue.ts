import { loadDockerPiConfig, providerIds } from '@learnn/shared'

const claudeVersion = '2.1.358'

/** ADR-024. Only these definitions can run on Docker. Managed Agents needs no image. */
export const dockerAgents = {
  pi: {
    version: '1.4.0',
    command: 'pi',
    protocol: 'rpc',
    providers: providerIds,
    imageFrom: loadDockerPiConfig,
  },
  'claude-code': {
    version: claudeVersion,
    command: 'claude',
    protocol: 'stream-json',
    tools: ['Read', 'Write', 'Edit', 'Glob', 'Grep'],
    providers: ['anthropic'],
    image: `foo-claude-code:${claudeVersion}`,
    // Keep the Node toolchain without inheriting its image environment (ADR-003).
    dockerfile: `FROM node:24.15.0-bookworm-slim AS agent
RUN npm install -g @anthropic-ai/claude-code@${claudeVersion} --no-audit --no-fund && npm cache clean --force
FROM scratch
COPY --from=agent / /
`,
  },
} as const
