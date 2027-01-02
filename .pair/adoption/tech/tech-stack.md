# 🛠️ Technology Stack

## Purpose

This document defines the **validated technology stack decisions** for the project. It serves as the authoritative reference for all technology choices (version included) that have been proposed by AI and validated by the development team during the **Strategic Preparation** and **Strategic Initiatives** phases outlined in the [way-of-working.md](../../knowledge/way-of-working.md).

**Who modifies this:** Development team with AI assistance (🤖🤝👨‍💻)  
**When:** During Strategic Preparation phase and when technology decisions are made  
**Authority:** All technology choices must be documented here before implementation

## Language and Runtime

- TypeScript v6.0 (`~6.0.3`) is adopted for all code. TypeScript 7 is deferred until typescript-eslint supports it.
- Node.js v24 LTS is the adopted production runtime; the `engines` floor is Node.js >= 22.19 (required by pi).
- ESM (`"type": "module"`) with NodeNext module resolution.

## Monorepo and Build

- pnpm v12.15 is the adopted package manager, with workspaces `apps/*`, `packages/*`, `tools/*`.
- All dependency versions live in the single `catalog:` of `pnpm-workspace.yaml`; workspace packages reference `catalog:` and never pin versions themselves.
- Turborepo v2.11 is adopted for task orchestration (`build`, `ts:check`, `test`, `lint`, `lint:fix`, `dev`, `clean`).
- `tsc` per package is the build; no bundler (server-side service). Exceptions: `esbuild` for the Lambdas, Vite for `apps/console`.

## Application Libraries

- `@earendil-works/pi-coding-agent` v1.4.0 is adopted as the executor, **pinned exactly** (gate A); it runs as `pi --mode rpc` inside the sandbox.
- `@anthropic-ai/claude-code` 2.1.358 is pinned in its own Docker image. It runs headless with stream JSON through the existing Anthropic model proxy ([ADR-024](./adr/adr-024-agents-plugin-model.md)).
- `@slack/bolt` v5.1 is adopted for Slack (Socket Mode, ack, Block Kit).
- `@linear/sdk` v99.0 is adopted for Linear; `@octokit/app` v16.1 and `@octokit/rest` v22.0 are adopted for GitHub (GitHub App). A sandbox reaches connector clients **only through the service**: a job's Unix socket for pi, custom tools for Managed Agents ([ADR-022](adr/adr-022-connectors-in-sandboxes.md)). The coordinator and the sandboxes call Connectors (MCP servers) through the connector gateway, with a minimal JSON-RPC client over `fetch` and no MCP SDK ([ADR-016](adr/adr-016-connector-gateway.md)).
- `@anthropic-ai/sdk` v1.3 is adopted for coordinator calls and for the Claude Managed Agents API (pinned beta header `managed-agents-2026-04-01`, ADR-004). The pi model proxy routes each run to its selected provider, Anthropic, OpenAI or OpenRouter ([ADR-021](./adr/adr-021-sandbox-start-from-environment.md)).
- The OpenCode Go subscription path for pi uses the existing Messages validator and an injected Fetch-compatible transport ([ADR-028](./adr/adr-028-environment-subscriptions.md)). Only offline fixtures supply it. Production remains disabled and live verification is deferred.
- OpenAI and OpenRouter, each with an API key, support chat answers and pi through native `fetch` over the Responses API ([ADR-017](./adr/adr-017-multi-provider-model-access.md), [ADR-021](./adr/adr-021-sandbox-start-from-environment.md)).
- `jose` 6.3.1 verifies Sign in with ChatGPT ID tokens in the disabled personal provider adapter (ADR-029).
- `zod` v4.6 is adopted for configuration and input validation.
- `commander` v15.0 is adopted for the admin CLI.
- `pino` v10.4 is adopted for structured JSON logging with secret redaction.

## Persistence

- SQLite in WAL mode via `better-sqlite3` v13.0 is the adopted database (one database for the service).
- The database location is configuration: tests open SQLite **in memory** (`:memory:`) with the same schema and migrations as production, so persistence tests run fast without files. No separate mock of the database layer is used.
- Litestream (latest stable, installed on the host) is adopted for continuous replication to S3-compatible storage; confirmed at gate B.
- DynamoDB is the second storage adapter ([ADR-010](./adr/adr-010-dynamodb-storage-adapter.md)): `@aws-sdk/client-dynamodb` and `@aws-sdk/lib-dynamodb` v3 (`^3.700.0`), imported only by `packages/storage-dynamodb`. CI runs the contract against `amazon/dynamodb-local`. Selected with `STORAGE=dynamodb`; SQLite stays the default.
- Serverless transport ([ADR-011](./adr/adr-011-lambda-sqs-fifo-transport.md)): `@aws-sdk/client-sqs`, `@aws-sdk/client-ssm` and `@aws-sdk/client-ec2` (docker-pi runner handoff, #141) v3 (`^3.700.0`) in `apps/service`; `esbuild` (`^0.28.2`) bundles the Lambdas from `apps/infra`; `@types/aws-lambda` (`^8.10.150`).
- Website diagrams (#135): `mermaid` (`^13.0.0`, catalog) in `apps/website` only, loaded dynamically in the browser by the `Mermaid` MDX component (`lib/mermaid.tsx`, `securityLevel: strict`); GitHub renders the README diagrams natively.

## Web Console

[ADR-015](./adr/adr-015-web-console-and-identity.md), `apps/console` only; versions in the `catalog:`.

- Vite (`^7.0.0`, `@vitejs/plugin-react` `^4.7.0`), React 19.0.0, Tailwind CSS 3.4.17, `next-themes` 0.4.6. UI components and tokens come only from `@learnn/brand`.
- Tests: Vitest with Testing Library and jsdom; Playwright component tests with axe (`@playwright/experimental-ct-react` 1.62.1, `@axe-core/playwright` 4.11.1).
- Google sign-in uses `fetch` and `node:crypto`: no OIDC, JWT or session library.

## Isolation

- Docker (or a compatible runtime, e.g. OrbStack on macOS) is adopted for the per-job sandbox: one container per job with the isolation profile in [ADR-003](./adr/adr-003-sandbox-isolation.md), verified at gate B. Bubblewrap is not used.

## Code Quality Tooling

- ESLint v9.39 with typescript-eslint v8.72 and Prettier v3.6, through the shared packages `@learnn/eslint-config`, `@learnn/prettier-config` and `@learnn/ts-config` (`tools/`).
- husky v9.1 is adopted for Git hooks.
- `@foomakers/pair-cli` v0.6.0 is a dev dependency for the pair knowledge base and skills.

## Release

- **Versioning**: annotated git tags (`vX.Y.Z`) with generated release notes cut by `pnpm release`. No changesets or other release tooling while deploy is manual from `main`; reconsidered only if versioned releases become necessary.
- **Deploy**: manual from `main` to the local macOS host via `pnpm deploy` (host build of the checkout + clean service restart, fail-closed preflight); `pnpm deploy:rollback` redeploys the previous tag. Self-hosted-runner CD and a GHCR image are deferred to the VPC move.
- **Tooling**: `tools/delivery` (`@learnn/delivery`); see [ADR-002 "Release, deploy and continuous delivery"](./adr/adr-002-infrastructure-strategy.md) and [docs/runbook-deploy.md](../../../docs/runbook-deploy.md).

## Infrastructure as Code

- AWS CDK v2 (`aws-cdk-lib`, `aws-cdk`, `constructs`, versions in the `catalog:`) is adopted in `apps/infra` to provision the EC2 host per sandbox provider ([ADR-007](./adr/adr-007-aws-cdk-host-provisioning.md)), and the serverless stack with the console's S3 bucket and CloudFront distribution ([ADR-015](./adr/adr-015-web-console-and-identity.md)).

## Testing

- **Framework**: Vitest v5.0 is adopted for unit, integration and contract tests (ESM/TypeScript-native, same runner as pair).
- **Coverage tool**: `@vitest/coverage-v8` v5.0 — coverage is measured and reported, **no enforced threshold**.
- **Standard**: everything that can be tested is tested, following the test pyramid from unit through integration up to E2E — unit ~70%, integration ~20%, contract/E2E ~10% (guidance, not quotas).
- **Database in tests**: SQLite `:memory:` with the real schema and migrations, one fresh instance per test; the data layer is never mocked.
- **Test doubles — fakes and stubs, no mocks** (same approach as the pair monorepo):
  - Each package keeps reusable fakes in `src/test-utils/` (e.g. in-memory SQLite, fake Slack client, fake Linear/GitHub connectors, scripted fake pi emitting RPC events). A fake implements the **same interface** as the real service and is passed in by construction (`new Runner(db, slack, executor)`).
  - Fakes are exported from the owning package (a `test-utils` entry point) and reused by other packages and apps instead of being rewritten.
  - Fakes have their own tests, so they behave like the real service.
  - This applies from unit up to E2E. `vi.mock`/`vi.fn`/`vi.spyOn` are not used — target zero; an exception needs a written reason in the test.
  - Failure injection at boundaries (crash before/after an external write, timeouts, restart) is a feature of the fakes.
- **Contract tests**: against the real pi and test accounts for Linear and GitHub; outside the fast gate, rerun on every update of pi, provider, SDK or connector rules.
- **TDD**: test-first for stories; for bugs a failing test that reproduces the defect is written before the fix. Failure tests are written together with the component they protect.

## AI Development

- **Assistants**: pi v1.4 (also the product's executor), Claude Code and Codex. Pair skills are canonical in `.claude/skills/` and symlinked at `.agents/skills/` for Codex and pi; other harnesses (Cursor, Windsurf) and the GitHub skill mirror are excluded in `pair.config.json`.
- **Strategic work** (architecture, assessment, review): the same assistants with a top-tier model (Claude Opus), through the pair skills.
- **MCP**: none in development. GitHub (issues, PRs, project board) is accessed through the authenticated `gh` CLI.
- **Maturity target**: Level 3 — Strategic AI Architecture (agent workflows and skills). Human review of all AI-generated code is required.
- **Product AI libraries**: `@anthropic-ai/sdk` v1.3 and pi v1.4.0 — see Application Libraries.
