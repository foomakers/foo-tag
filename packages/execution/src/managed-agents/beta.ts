/**
 * The Claude Managed Agents beta API is pinned to ONE version (ADR-004,
 * tech-stack.md). The header travels on every request the `managed-agents`
 * provider issues; a contract test guards it so an SDK/endpoint update that
 * moves the beta version fails loudly instead of silently talking to a new API.
 */
export const MANAGED_AGENTS_BETA_HEADER = 'managed-agents-2026-04-01'

/** The HTTP header name carrying the pinned beta version. */
export const ANTHROPIC_BETA_HEADER_NAME = 'anthropic-beta'
