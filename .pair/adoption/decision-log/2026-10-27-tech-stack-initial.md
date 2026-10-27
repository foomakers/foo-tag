# Decision: Initial tech stack

## Date

2026-10-27

## Status

Active

## Category

Library Choice

## Context

Bootstrap stack assessment for LearnnTag (Type A, modular monolith per ADR-001). pi is the executor and runs on Node.js, so the runtime follows it. External integrations: Slack, Linear, GitHub, Anthropic, S3-compatible storage. The owner asked for fast persistence tests using in-memory SQLite.

## Decision

Initial tech stack adopted: TypeScript v6.0 on Node.js v24 LTS (floor 22.19), ESM; pnpm v12.15 with a single catalog; Turborepo v2.11; pi v1.4.0 pinned; `@slack/bolt` v5.1; `@linear/sdk` v99.0; `@octokit/app` v16.1 and `@octokit/rest` v22.0 (used only in the credential proxy); `@anthropic-ai/sdk` v1.3 with an Anthropic API key; `zod` v4.6; `commander` v15.0; `pino` v10.4; SQLite (WAL) via `better-sqlite3` v13.0 with in-memory databases in tests; Litestream for replication; Docker containers for the sandbox (ADR-003, replaces Bubblewrap after the local-macOS decision); ESLint v9.39, typescript-eslint v8.72, Prettier v3.6, husky v9.1; no release tooling.

## Alternatives Considered

- **TypeScript 7**: deferred, no typescript-eslint support yet.
- **Raw HTTP clients for Slack/Linear/GitHub**: rejected, official SDKs handle protocol details (ack, pagination, App auth).
- **Mocking the database layer in tests**: rejected in favour of in-memory SQLite with real migrations (faster to write, closer to production).
- **Changesets**: not needed while deployment is manual from `main`.
- **Multiple model providers**: out of scope; one provider per the PRD.

## Consequences

Library versions are added to the pnpm catalog when first used. Litestream, Docker and MinIO are host dependencies, not npm ones. The `db` code accepts a configurable location so tests use `:memory:`.

## Adoption Impact

- `adoption/tech/tech-stack.md`: core sections (language and runtime, monorepo and build, application libraries, persistence, isolation, code quality tooling, release).
