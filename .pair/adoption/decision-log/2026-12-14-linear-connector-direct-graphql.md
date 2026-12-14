# Decision: Linear backlog connector uses direct GraphQL fetch, not `@linear/sdk`

## Date

2026-12-14

## Status

Active

## Category

Technical

## Context

tech-stack adopts `@linear/sdk` for Linear. The #44 connector is read-only (two queries, cursor pagination, 10s timeout) and mirrors the existing `RestGitHubBacklogApi`, which also uses plain `fetch` with an injected `fetch` for tests. The SDK adds a large dependency and typed surface for write operations the bot never uses; `assertLinearReadOperation` enforces read-only at the transport.

## Decision

The read-only backlog connector (`linear-backlog-graphql.ts`) uses `fetch` against the Linear GraphQL API. `@linear/sdk` stays adopted for any future write or credential-proxy use.

## Consequences

Smaller dependency surface, fake-fetch contract tests. Schema changes in Linear are caught by contract tests, not SDK types. Revisit if the connector gains writes or needs more of the schema.
