# 🚀 Infrastructure

## Purpose

This document defines the **validated infrastructure and deployment decisions** for the project. It serves as the authoritative specification for all DevOps practices, deployment strategies, and infrastructure patterns that have been proposed by AI and validated by the development team during the **Strategic Preparation** and **Continuous Value Delivery** phases outlined in the [way-of-working.md](../../knowledge/way-of-working.md).

**Who modifies this:** Development team with AI assistance (🤖🤝👨‍💻) during infrastructure planning and deployment optimization  
**When:** During Strategic Preparation, Sprint Execution, and infrastructure evolution  
**Authority:** All deployment and infrastructure implementations must follow these adopted standards

## Environments

- **Development (macOS)**: each package can be developed and tested **in isolation** in a `dev` profile where external dependencies (Slack, GitHub, Linear, Anthropic, Docker runtime, pi) are replaced by the fakes from the owning package's `test-utils`, selected by configuration — no full integration needed locally. Each increment is then **released on the real services**, dogfooding on `foomakers/foo-tag` first ([development strategy](../decision-log/2026-10-27-development-strategy.md)).

- **POC**: one local machine (macOS) running the service, Docker and MinIO ([ADR-002](./adr/adr-002-infrastructure-strategy.md)). No staging.
- **Target after the POC**: a cloud VPC; storage is a follow-up decision. An AWS EC2 host per sandbox provider, provisioned by CDK, is available ([ADR-007](./adr/adr-007-aws-cdk-host-provisioning.md)).

## Execution and Isolation

- Two sandbox providers ([ADR-004](./adr/adr-004-sandbox-provider-abstraction.md)): `managed-agents` (Anthropic cloud environment, no sandbox infrastructure on our side; first) and `docker-pi` (below; second).

- When no [environments](./adr/adr-019-environments.md) exist at startup, the service creates one per agent in use by `SANDBOX_PROVIDER` and `SANDBOX_CHANNEL_PROVIDERS`, with `ANTHROPIC_MODEL`. `SANDBOX_PROVIDER` sets the org default. Channel overrides select their own environments. Later starts never write environments, and the EC2 runner never seeds. With `SANDBOX_PROVIDER` unset or invalid nothing is seeded. Runs use the configured environments. If none exist, those variables still select the provider ([ADR-021](./adr/adr-021-sandbox-start-from-environment.md)). The EC2 runner reads provider keys saved in the console for the model proxy.
- With `docker-pi`, the service runs as a Node.js process on the host and starts **one Docker container per sandbox** ([ADR-003](./adr/adr-003-sandbox-isolation.md)). The service verifies the running container against its configured SQLite file (`DB_PATH`) and workspace boundary before launching pi or Claude Code.
- A pi container waits, without processes, for its thread's next run: the environment's auto-stop minutes (0–240, default 30), at most four containers per host. Then it is removed with its workspace ([ADR-025](./adr/adr-025-sandbox-outlives-its-run.md)). Containers left by a crash are removed when the service starts.
- Container profile: `--network none`, non-root user, read-only root filesystem, only the job workspace (with the repository clone) writable, `--cap-drop ALL`, `no-new-privileges`, CPU/memory/PID limits.
- The credential proxy and the model proxy are reachable from a container **only through mounted Unix sockets**, both opened by the service for one container with fresh capabilities for each run. A pi environment with network rules adds a third one, the egress proxy: the container still has no network, and the service connects on its behalf to public addresses on ports 80 and 443 that the rules allow ([ADR-026](./adr/adr-026-sandbox-network-rules.md)). The Docker socket is never mounted into a container.
- With `managed-agents`, the service provisions a new cloud environment when network rules change. Without rules it uses `ANTHROPIC_ENVIRONMENT_ID`.
- Fail-closed: if Docker is unavailable or the isolation profile fails its tests, no job starts.

## Storage

- SQLite on a local persistent volume, replicated by Litestream.
- MinIO (local container) is the S3-compatible storage for database replication and job output/manifests; replaced by the provider's object storage on the VPC.
- The private archive also holds [named sandbox patches](./adr/adr-027-named-sandbox-patches.md). Match the MinIO or CDK lifecycle on `patches/` to `PATCH_RETENTION_DAYS` (30 by default). The service caps each patch at `PATCH_MAX_BYTES` (5,000,000 by default). Keep replicas, run results and console assets outside this rule. See the [deploy runbook](../../../docs/runbook-deploy.md#named-sandbox-patches).

## CI/CD

- GitHub Actions on `foomakers/foo-tag` runs `pnpm quality-gate` on every pull request, plus the browser component and axe checks of the console in the Website job; the pipeline is provisioned by `/pair-capability-setup-gates`.
- Deployment is manual for the POC: annotated-tag releases (`pnpm release`) and manual deploy from `main` to the local macOS host (`pnpm deploy`), with `pnpm deploy:rollback` for rollback. Strategy and five dimensions (target, artifact, versioning, trigger, rollback) in [ADR-002 "Release, deploy and continuous delivery"](./adr/adr-002-infrastructure-strategy.md); step-by-step in the [deploy runbook](../../../docs/runbook-deploy.md). Self-hosted-runner CD is deferred to the VPC move.

## Infrastructure as Code

- AWS CDK (`apps/infra`, [ADR-007](./adr/adr-007-aws-cdk-host-provisioning.md)): one stack per provider (`FooTag-docker-pi`, `FooTag-managed-agents`); verified on a local AWS emulator. The macOS POC host has no IaC: the [deploy runbook](../../../docs/runbook-deploy.md) documents host preparation (Docker, MinIO, Litestream, environment file) and restore on an empty host.
- Serverless stack `FooTag-serverless` ([ADR-011](./adr/adr-011-lambda-sqs-fifo-transport.md)): DynamoDB table, SQS FIFO + DLQ, ingress and worker Lambdas, Function URL; worker may `sqs:SendMessage` to its own queue (continuations, [ADR-013](./adr/adr-013-managed-agents-runs-across-invocations.md)), `MAX_RUN_MINUTES` via CDK context `maxRunMinutes` (default 60); secrets in SSM parameter `/foo-tag/serverless/env`. Runbook: [deploy runbook §7](../../../docs/runbook-deploy.md).
- Web console ([ADR-015](./adr/adr-015-web-console-and-identity.md)), in `FooTag-serverless`: private S3 bucket behind CloudFront (origin access control), API Lambda on `/api/*` with capped concurrency, DynamoDB TTL on expired sessions, output `ConsoleUrl`. It reads the bot tokens of the environment parameter only for the client probes and the lookup of a channel to link. Its role reaches only the settings (`CONFIG`, provider caps, Connector availability), console, identity-link, org role, channel allowlist, channel defaults and environments partitions of the table, only reads the thread settings one, queries the dashboard's (budget counters and blocks, connector state, run records), reads inputs, operations and checkpoints without their text (`dynamodb:Attributes`), and may `sqs:SendMessage` to the chat queue (link confirmations, Tune saves). Runbook: [deploy runbook §7.2](../../../docs/runbook-deploy.md).
- [Agent builds](./adr/adr-024-agents-plugin-model.md) run on the Docker host. `PI_IMAGE` supplies pi 1.4.0 at first setup. An org admin installs Claude Code 2.1.358 in process with a host runtime or via the existing console FIFO, worker and EC2 runner queue. The runner needs access to the Node image and npm during the build. The resulting image stays on that host. When replacing the host, rebuild pi and switch Claude Code off and reinstall it. See the [runbook](../../../docs/runbook-deploy.md#coding-agents).
- docker-pi runner ([ADR-012](./adr/adr-012-ec2-runner-docker-pi.md)), which reads the Connector keys from the environment parameter or `keys/connector/*` ([ADR-022](./adr/adr-022-connectors-in-sandboxes.md)): one Graviton instance (IMDSv2, no inbound, stopped when idle) + standard queue + DLQ in `FooTag-serverless`; `idleStopMinutes` (default 5, counted from the stop of the last container), `runnerInstanceType`, `volumeGib` CDK context. Runbook: [deploy runbook §7.1](../../../docs/runbook-deploy.md).

## Secrets

- **OpenCode Go** ([ADR-028](./adr/adr-028-environment-subscriptions.md)) stays disabled. No new environment key, infrastructure grant or deployment switch. Offline tests exercise the existing secrets port with a synthetic versioned key under `provider/opencode-go`. Only the reference and four-character hint go into subscription settings. The proxy host resolves the selected version once per eligible pi lease. The console never reads the key back, and the sandbox never receives it.

- On the EC2 host, the env file and the git clone token are SSM SecureStrings (`/foo-tag/<provider>/env`, `/foo-tag/<provider>/clone-token`), read at boot with a least-privilege instance role.
- Service keys (Slack, Linear, GitHub App, Anthropic, OpenAI, OpenRouter, storage) live in a local environment file, git-ignored (`.env*`), read only by the service. They are never mounted into a container and never committed.
- The Google OAuth client secret (`CONSOLE_GOOGLE_CLIENT_SECRET`) lives in the SSM SecureString `/foo-tag/serverless/env` with `CONSOLE_GOOGLE_CLIENT_ID`, `CONSOLE_COMPANY_DOMAIN` and `CONSOLE_URL`; only the console Lambda parses them. `LINK_SIGNING_KEY` signs the account links and is read, from the same parameter, by the service and the console ([ADL](../decision-log/2026-12-24-account-link-confirmation.md)). `FOO_TAG_ORG_ADMINS`, in the same parameter, lists the emails of the first org admins: only the console parses it, and stores the first nonempty list once ([ADL](../decision-log/2026-12-24-org-admin-and-roles.md)). Session tokens are stored only as SHA-256 hashes; codes, tokens and secrets are never logged.
- Configure the GitHub App with `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` in the service `.env` or its SSM env parameter. Installation grants are kept in process memory. Only the repository-scoped Contents read grant goes to Managed Agents for mounting. The runner's separate bootstrap `clone-token` keeps its existing purpose. [ADR-014](./adr/adr-014-github-app-installation-tokens.md)
- A GitHub App saved in the console ([ADR-020](./adr/adr-020-console-managed-github-app.md)) wins over those two variables. Its private key is one SecureString, `/foo-tag/serverless/keys/github-app/<random id>`, new at each save and deleted once replaced or removed. The console role may also `ssm:GetParameter` and `ssm:DeleteParameter` there, to check the repositories; worker and docker-pi runner may only read it, cached for at most 60 seconds. The store keeps App ID and reference. An unreadable key blocks repository access; it never falls back.
- `OPENAI_API_KEY` and `OPENROUTER_API_KEY` are optional and turn their provider on. They live in the service `.env` or its SSM env parameter, next to `ANTHROPIC_API_KEY`. `FOO_TAG_PROVIDERS` holds models and defaults, never keys. Keys are redacted from provider errors. [ADR-017](./adr/adr-017-multi-provider-model-access.md)
- Keys saved in the console ([ADR-018](./adr/adr-018-console-managed-secrets.md)) are one SSM SecureString each under `/foo-tag/serverless/keys/`. The console role may only `ssm:PutParameter` there (exceptions: the GitHub App key above, the Slack bot token below), the worker only `ssm:GetParameter`, cached for at most 60 seconds. The store keeps the reference and the last 4 characters. A console key wins over the env parameter's.
- Slack tokens saved in the console ([ADL](../decision-log/2026-12-24-guided-setup-state.md)) are keys of the same path: `slack/bot-token`, `slack/signing-secret`. The ingress may read only the signing secret; the docker-pi runner and the console only the bot token (the console to look channels up and check the connection). The workspace item holds their references and the bot identity. They win over the env parameter's; without either, the ingress refuses every request.
- The Telegram bot token (`TELEGRAM_BOT_TOKEN`, from BotFather) is a secret like the others: it lives in the same env file, an SSM SecureString on the host. The Bot API puts it in the request URL path, so the adapter redacts it from logs, errors and API failures (`@learnn/telegram` `redactToken`). Telegram uses outbound long polling only: no inbound port, no webhook, no new infrastructure.
- For [channel access changes](../decision-log/2026-12-12-channel-access.md), supply the operator CLI with the workspace bot token and the operator's own `SLACK_USER_TOKEN`. Keep the user token in the operator shell only. Never pass tokens as command arguments.
- On DynamoDB, `apps/admin-cli` reads Connector definitions from the table and gets Slack tokens and Connector keys from the operator environment. Load the bot token and environment-backed keys from `/foo-tag/serverless/env`. Supply a console-managed Connector key under its exact versioned reference from `/foo-tag/serverless/keys/`. The operator handles SSM access. [Deploy runbook §7.11](../../../docs/runbook-deploy.md#711-resolve-uncertain-operations-on-dynamodb)

## Prerequisites

- Docker (or a compatible runtime such as OrbStack) on the host.

## Observability

- **POC: passive observability only** — no external platform, no active alerting.
- **Logging**: structured JSON via `pino` with job, run, input and operation IDs; levels `debug`/`info`/`warn`/`error`; secrets redacted, no full payloads by default; stdout plus a rotated local file.
- **Metrics**: computed from the database and shown by `agent status` — pending inputs and oldest age, active and queued sandboxes, triage rate (answered without sandbox), blocks by reason, `uncertain` operations, budget used, disk space, age of the last backup replica.
- **Tracing**: not used; single process, correlation through job/run IDs in logs.
- **v2**: alerts to an admin Slack channel, external heartbeat, Prometheus metrics and dashboards.

## Website hosting

The website (`apps/website`) is a static export hosted on **Cloudflare Pages** by direct upload (`wrangler pages deploy out`) from GitHub Actions (`deploy-website.yml`, `website-preview-deploy.yml`). Gated by the repository variable `WEBSITE_DEPLOY_ENABLED`; secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`; variable `CF_PAGES_PROJECT`. It is independent of the service host. See [decision log](../decision-log/2026-12-15-website-and-brand-identity.md).
