# Runbook: release, deploy and rollback (local macOS host)

POC delivery for FooTag: manual from `main` to the local macOS host (host mode: Slack over Socket Mode or Telegram polling, SQLite by default; Telegram setup: [setup-telegram.md](setup-telegram.md)). The serverless stack on AWS Lambda is in § 7. See
[ADR-002](../.pair/adoption/tech/adr/adr-002-infrastructure-strategy.md),
[infrastructure.md](../.pair/adoption/tech/infrastructure.md) and
[tech-stack.md § Release](../.pair/adoption/tech/tech-stack.md). Tooling lives in `tools/delivery`
(`pnpm release`, `pnpm deploy`, `pnpm deploy:rollback`).

## 1. Host preparation

Prepare the macOS host once (per infrastructure.md § Prerequisites, Storage, Secrets):

1. **Node + pnpm**: Node `>=22.19.0`, `pnpm@12.15.0` (`corepack enable`).
2. **Docker runtime** (OrbStack or Docker Desktop) — required for the `docker-pi` sandbox provider.
3. **MinIO** (S3-compatible storage) container for DB replication and job output (host mode; the serverless stack has no host, see § 7).
4. **Litestream v0.5.8+** for SQLite replication (not needed with `STORAGE=dynamodb`).
5. **Env file**: a git-ignored `.env` at the repo root with all keys (Slack, Linear, GitHub App,
   Anthropic and optional AI providers, storage). **Never committed, never bundled into the artifact, never mounted into a
   container** (infrastructure.md § Secrets). `.env*` is git-ignored.
   Add both `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` from the App installed on selected
   repositories. The App uses Contents read and Issues read/write. Follow the
   [GitHub App setup](runbook-onboarding.md#2-github-app-least-privilege).
   Set `COMMAND_ALLOWLIST` to the comma-separated Slack member IDs allowed to issue `run`, `stop` and
   `resume` in the bound channel. For example, use `COMMAND_ALLOWLIST=U012ABC3456,U078DEF9012`.
   Copy each member ID from their Slack profile. Spaces around IDs and empty entries are ignored.
   **An unset or empty list denies all three commands to everyone.** Restart the service after changes.
   Set `S3_ENDPOINT` (for example `http://127.0.0.1:9000`; a path prefix is kept), `S3_BUCKET`,
   `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` for the run archive. **Without all four, every run
   fails its save and is marked `checkpoint_failed`; none is reported done.** Create the bucket first.
6. **Sandbox provider** — Sandboxes start from the stored [environments](#79-environments-adr-019), which
   replace the two variables below once they exist. The first start creates them from these values.
   Export `SANDBOX_PROVIDER=managed-agents` or `SANDBOX_PROVIDER=docker-pi`
   to the service process for skill runs (ADR-004). The deploy tool defaults to `managed-agents`.
   The service can omit the provider only for coordinator-only use with no waiting jobs.
   A channel entry in `SANDBOX_CHANNEL_PROVIDERS` overrides the global choice.
   - For `managed-agents`, `pnpm deploy` still checks that the file at `CREDENTIAL_PROXY_SOCKET`
     exists. Connectors do not use that tunnel: the service answers their tool calls itself.
   - Set up each agent used by an environment. An agent without its settings starts nothing: the
     thread gets the agents that are available.
   - For `managed-agents`, set `ANTHROPIC_AGENT_ID` and `ANTHROPIC_ENVIRONMENT_ID`.
   - For `docker-pi`, set `PI_IMAGE` to an image available to Docker with `pi@1.4.0`
     on its PATH. The service runs `pi --mode rpc` inside that image.
     The setting is checked at startup. See [Coding agents](#coding-agents) to add Claude Code.
   - The service opens two sockets per container and mounts them read-only: `/run/model-proxy.sock` for
     the model, `/run/credential-proxy.sock` for the channel's Connectors. Remove
     `PI_CREDENTIAL_PROXY_SOCKET` from older settings: it is ignored.
7. **Service restart commands** (optional overrides): `LEARNN_START_CMD` / `LEARNN_STOP_CMD` /
   `LEARNN_BUILD_CMD` only to use another host process manager (e.g. `launchctl`). Defaults run the
   `@learnn/service` `start`/`stop` scripts (pidfile and log in `var/`; also `status`).
8. **Channel access**. Set [the initial channel admin IDs](../README.md#channel-access) before
   starting the service with this release. A channel with no grants refuses every mention and command.

### Named sandbox patches

Configure the same private archive on the service, Lambda worker and Docker runner. Use the host
`.env`, EC2 provider SecureString (§6) or serverless environment SecureString (§7) as appropriate.
Keep keys out of agent environments. Set these values before accepting jobs and restart the processes
after changes.

| Setting                                                                | Default            | Purpose                                                                                                |
| ---------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------ |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Required for saves | Use the run archive with permission to put and get `patches/*` in addition to existing run permissions |
| `S3_REGION`                                                            | `us-east-1`        | Signing region for the service archive. On AWS match the bucket and regional endpoint                  |
| `PATCH_RETENTION_DAYS`                                                 | `30`               | Positive whole days from save. Match the bucket rule below                                             |
| `PATCH_MAX_BYTES`                                                      | `5000000`          | Positive whole bytes for the complete encoded diff (5 MB by default)                                   |

**AWS.** Each host stack and the serverless stack provision a retained private archive bucket.
Use the `ArchiveBucket` stack output as `S3_BUCKET` for a new archive. For an existing archive
keep its settings and add the same rule there. Never use the console bucket. Deploy with
`-c patchRetentionDays=30` or your chosen value. Verify the rule on the bucket the service actually uses.

```bash
aws s3api get-bucket-lifecycle-configuration --bucket "$S3_BUCKET" --region "${S3_REGION:-us-east-1}"
```

Look for an enabled expiration rule with prefix `patches/` and the configured number of days.
Preserve all other rules, including those for backups. For a versioned archive also expire noncurrent
patch versions. [S3 rounds expiration to UTC midnight](https://docs.aws.amazon.com/AmazonS3/latest/userguide/intro-lifecycle-rules.html).
The service refuses restore at the recorded expiry even if storage cleanup runs later.

**MinIO.** On the operator's configured `local` alias, inspect the rules first. If the patch rule is
absent, [add it once](https://docs.min.io/aistor/reference/cli/mc-ilm-rule/mc-ilm-rule-add/).
Use the same prefix on an existing bucket. Never apply this expiration to the whole bucket.

```bash
mc ilm rule ls "local/$S3_BUCKET"
mc ilm rule add --prefix "patches/" --expire-days "${PATCH_RETENTION_DAYS:-30}" "local/$S3_BUCKET"
mc ilm rule ls "local/$S3_BUCKET"
```

**Verify and recover.** On each deployed agent, edit a harmless file and stop the sandbox.
The service records `save_patch` before putting a patch, reads it back, verifies SHA-256 and
stores its name, base and expiry. Check for a verified operation and the matching thread notice.
From another thread in the same channel, send `restore <name>` as an allowed member.
Confirm the commit and file. Check refusal in a different channel and with an expired test record.
A clean tree produces no patch notice.

With an effective idle timeout of zero, the restore sandbox stops immediately after the run. Send a code request
in the same thread before the patch expires. That request reapplies the patch once in a fresh
container. An unchanged restore produces no duplicate patch notice.

If the thread reports “not saved”, check the operation status, archive permissions, object size
and temporary disk space. Nested Git repositories and submodules fail capture. On Docker, preserve
the UUID workspace in the service's temporary directory on the host or runner before cleanup.
Treat its contents as untrusted. Recover files in isolation without running its Git hooks or scripts.
Managed Agents needs an extra turn and [session file access](https://platform.claude.com/docs/en/managed-agents/files).
Check provider availability and the turn result. The provider controls the lifetime of session files.
Restore uploads request a one-hour expiry. There is no retained host copy for that agent.
A `capture_patch` operation reserves the name before capture, and a separate `patch_notice`
operation records the notification delivery. If a notice is confirmed unsent, retry the stop or
continuation; the archive is reused. If delivery is uncertain, do not resend automatically.
Inspect the capture operation's reserved name and verified patch record, check the original chat
thread for the notice, and reconcile with an authorized channel member before clearing the pending
operation. The archive is retained for its normal expiry.

**Rollback.** Drain queued restores before reverting worker, service and runner together.
Older builds cannot restore patches. Leave the bucket and prefix rule in place for remaining
objects, including any unverified upload. The SQLite `patches` table and DynamoDB `PATCHES` records
can stay. Metadata distinguishes expired names from unknown ones. Before shortening a lifecycle,
let patches with longer promised retention expire.

### Pilot configuration

- `SLACK_THREAD_FOLLOW_HOURS` defaults to 24 hours after the latest authorized Slack mention. Set a positive number of hours to change the window or `off` to restore author-specific reply routing.
- In App mode, the service mints separate repository-scoped grants for reads, issue writes and
  Contents-only Managed Agents mounts. A grant refreshes on use when five minutes or less remain.
- For legacy mode, unset both App variables and restart with the legacy `GITHUB_TOKEN`,
  `GITHUB_ISSUES_WRITE_TOKEN` and `ANTHROPIC_GITHUB_READ_TOKEN` as needed. Keep the write and mount
  secrets distinct. The service ignores these three variables while App mode is configured.
- **Migrations.** The first start with this release creates the pilot KPI and session timing
  tables in the SQLite database. Back up (or confirm the Litestream replica) before deploy.
- **Unknown outcome.** An issue update that times out is reported `failed`. No unblock command
  exists; retry by re-running.

## 2. Release (cut a version)

From a clean `main`:

```bash
pnpm release            # patch bump (default); --minor / --major to choose; --github to publish a GitHub Release
```

- Refuses off `main` or on a dirty tree (fail-closed).
- Creates an annotated tag `vX.Y.Z` with release notes from the commit subjects since the previous tag.
- Idempotent: re-running on a HEAD that already carries the latest tag is a no-op.
- Push the tag if you did not pass `--github`: `git push origin vX.Y.Z`.

## 3. Deploy (to the local host)

From the clean, tagged commit:

```bash
git checkout vX.Y.Z     # or stay on main at the tagged HEAD
pnpm deploy
```

`pnpm deploy`:

1. **Preflight (fail-closed)** — refuses a dirty tree, a non-tagged commit, or a missing provider
   prerequisite (env file; Docker for `docker-pi`; credential-proxy tunnel for `managed-agents`),
   leaving the previous version running.
2. **Build** — host build of the checkout (`turbo run build`); no container image.
3. **Restart** — stops the running service (tolerated if not running) and starts the new build, so
   the dogfooding bot on `foomakers/foo-tag` answers from the deployed version.

Verify: confirm the bot answers from the new build.

### Coding agents

An **org admin** manages the Docker catalogue. pi 1.4.0 is the default agent.
The first Docker start records `PI_IMAGE` once. Keep that image on the host.
The org default _environment_ is a separate choice. Managed Agents runs as
a hosted service and needs no install.

- **Serverless** — Deploy the console, worker and [EC2 runner](#71-docker-pi-runner-adr-012)
  together. The console sends a build attempt to the worker FIFO. The
  worker starts EC2 and hands the attempt to the runner queue. Only the
  runner builds and checks `foo-claude-code:2.1.358`. Check
  `journalctl -u runner.service` and the queues if the state stays
  `installing`. An old runner cannot handle the build request.
- **Local host** — The chat daemon has no HTTP listener. For an embedded
  console, pass the host’s storage and Docker runtime to the same console
  handler. Forward the [console](#72-web-console-and-google-sign-in-adr-015) request with its
  session cookie and origin. The handler checks the org role and performs
  the build in process. The deployed Lambda never receives this runtime.

```ts
import { NodeDockerRuntime } from '@learnn/execution'
import { createConsoleHandler } from './lambda/console.js'

// In the service host, use its loaded environment and already-open storage ports.
const handle = createConsoleHandler(
  {
    env: { ...env, ENV_PARAMETER: 'local' },
    secrets: { read: async () => '{}' },
    openPorts: async () => ports,
  },
  { agentRuntime: new NodeDockerRuntime() },
)
```

1. Enable Anthropic with the org API key and allow a model. Use **Plugins e
   Agents → Agents installati → Installa**. Installing twice cannot start
   a second build. If Docker is unavailable before a local build, restore
   it and try again. A failed build leaves Claude Code out of **Ambienti**.
2. For a build failure, restore access to the Node image and npm. For a
   version mismatch, check the deployed release and runner. For dispatch
   failure, check both queues and EC2 startup. Choose **Riprova** and wait
   for **Attivo**. Use **Aggiorna** to check an EC2 build in progress.
   If a storage outage prevents saving the result, restore writes. The
   queue and build each have a 15-minute timeout. After expiry, choose
   **Aggiorna** to see **Errore**, then **Riprova**.

![The org admin sees the Claude Code build failure and Riprova alongside the active pi default](../apps/website/public/images/console/agents-failed.png)

_This test installation rejected an invalid Dockerfile. The account is fictional._

3. Choose **Ambienti → Nuovo ambiente**. Enter **Web**, choose **Claude Code**,
   **Anthropic** and an allowed model. Choose **Salva**. Select **Web** in
   a new thread with `tune` and request a code change.

![The org admin selects Claude Code with Anthropic and claude-sonnet-4-6 in Web](../apps/website/public/images/console/agent-environment.png)

_Only active Docker agents are available._

4. To roll back, choose **Disattiva** under **Agents installati**. Existing
   runs finish and the image stays on disk. The next start is refused,
   including for a locked thread. Reinstall Claude Code or edit the
   environment explicitly. After a version change, switch off the old
   version before installing the new one. pi cannot be turned off.

![Web is invalid after Claude Code is switched off and pi remains the org default](../apps/website/public/images/console/agent-disabled.png)

_FooTag preserves the selection without silently switching to pi._

**Verify on a disposable Linux Docker host** with workspace dependencies built.

```sh
AGENT_BUILD_CONTRACT=1 pnpm --filter @learnn/execution test src/agents/install.test.ts
CLAUDE_CODE_REAL_CONTRACT=1 pnpm --filter @learnn/execution test real-claude-code.contract.test.ts
```

The first test reproduces the failed build and retry. The second runs
Claude Code through the per-job model socket with a scripted Anthropic
upstream. The old pi gate refused it. The integrated run returned
`socket reply` with one audit entry, and found no service key in the
container, request or logs. See the [contract evidence](claude-code-contract.md).
Claude Code receives the repository and model only. The service uses the
org API key, refuses subscriptions and charges the org for other users’
requests, a risk the owner accepted in [ADR-024](../.pair/adoption/tech/adr/adr-024-agents-plugin-model.md).
AWS and live Anthropic calls remain unverified.

## 4. Rollback (restore the previous version)

After a bad deploy:

```bash
pnpm deploy:rollback
```

- Resolves the previous tag and checks it out, then redeploys it with the **same** deploy mechanics
  and fail-closed guards.
- Refuses when there is no previous tag to roll back to.

Verify: confirm the bot answers from the restored (previous) build.

### Uncertain Connector writes

A [Connector write](../README.md#enable-a-write) that was sent but not confirmed (timeout, 5xx, lost answer, crash) is `uncertain`. It may or may not have happened. The service never sends the same call again: a redelivered message or the same request later in the thread only repeats the notice.

![Synthetic replay: the reply and agent status list operation 1 as uncertain; link is refused while the lookup does not confirm the reference, then settles it; retry is refused for a tool that is not idempotent](../apps/website/public/images/connectors/uncertain-write.png)

1. `agent status` lists the operation, its id and the commands it accepts.
2. Look in the tool for the issue, page or comment.
3. If it is there: `agent op <id> link <ref>`, with its id (`ENG-12`, a page or dashboard id). The tool's lookup must return an item with exactly that id, otherwise nothing changes.
4. If it is not there and the tool is idempotent: `agent op <id> retry` sends the recorded input again on the same row. It is refused for every other tool: ask again in chat with different wording or another thread.

On a SQLite host, `agent op` reads `FOO_TAG_CONNECTORS` and the keys from its shell, plus `DB_PATH`, `SLACK_BOT_TOKEN` and your `SLACK_USER_TOKEN`. For DynamoDB, follow [§7.11](#711-resolve-uncertain-operations-on-dynamodb). Only a channel admin can use `agent op`.

| Lookup                                         | Tools                                                                                              |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| yes                                            | Linear issues, documents and projects; Notion pages and databases; PostHog dashboards and insights |
| no: `link` is refused and the row stays listed | GitHub, comments, PostHog annotations                                                              |

The guard compares the exact input. If the model rewords the title or body, it is a different write.

### Restore prior Slack reply routing

On the host, set `SLACK_THREAD_FOLLOW_HOURS=off` in `.env` and restart the service. On Lambda, set `"SLACK_THREAD_FOLLOW_HOURS": "off"` in `/foo-tag/serverless/env`. Apply the same value to the Worker function’s environment configuration, preserving its other variables, and wait for `LastUpdateStatus` to report `Successful`. The configuration update starts new Worker execution environments so they reload the SSM JSON. [AWS Lambda configuration updates](https://docs.aws.amazon.com/lambda/latest/api/API_UpdateFunctionConfiguration.html)

The current build keeps stored passive exchanges out of direct prompts and author-specific routing. Use the setting before considering a binary rollback, since an older build can interpret those records as direct conversation history. Verify an authorized mention still gets normal handling and an ordinary reply from a different allowlisted member stays quiet while no job is active. To re-enable following, remove the override or set a positive duration and restart or refresh the Worker again. Passive checks use the existing thread budget, including model calls that choose silence. They use no tools or sandbox.

### AI providers and models

[ADR-017](../.pair/adoption/tech/adr/adr-017-multi-provider-model-access.md). Not yet exercised against the real OpenAI and OpenRouter APIs.

**Turn on**

1. Put `OPENAI_API_KEY`, `OPENROUTER_API_KEY` or both next to `ANTHROPIC_API_KEY`: in `.env` on the host, in the SSM SecureString `/foo-tag/<provider>/env` on EC2 or `/foo-tag/serverless/env` on Lambda.
2. Set a tariff for every model before listing it, `agent budget set-tariff <model id> <input> <output>`. Without one, its answers are blocked. OpenRouter can route a model to upstreams with different prices: use the highest.
3. Set `FOO_TAG_PROVIDERS` in the same place ([format](https://tag.foomakers.com/docs/operations/configuration#model-and-budget)). Listing a model whose provider has no key stops the startup.
4. Restart the service. On Lambda, replace the warm Worker environments so bootstrap reloads the SecureString.
5. In a thread, send `model` and check the allowed list, then set each new model and ask a question.

Triage always runs on `defaultModel` without effort, whatever a thread chose. Its cost counts against the same budget. Docker pi and Managed Agents ignore these settings.

**Revert**

1. Unset `FOO_TAG_PROVIDERS` to return to `ANTHROPIC_MODEL` alone, or remove single models from it.
2. Remove `OPENAI_API_KEY` and `OPENROUTER_API_KEY` in the same change if no listed model uses them, restart as above, then revoke the keys at the provider.
3. Threads that had chosen a removed model get a refusal with the allowed values. `model default` in the thread clears the choice.

## 5. Backup and restore on an empty host

No IaC for the POC (infrastructure.md § IaC). Targets: **RPO ≤ 15 min** (continuous replication,
`sync-interval: 1s`), **RTO ≤ 4 h** (measured per drill).

### Replication (continuous)

[`litestream.yml`](../litestream.yml) replicates `DB_PATH` to the MinIO bucket (`S3_*` keys, prefix
`db/`). Credentials are read from the host `.env`, never stored in the config or a container:

```sh
set -a; . ./.env; set +a
litestream replicate -config litestream.yml
```

Keep it running under the host process manager. Check freshness with `agent status`
(`last backup age`); `replica unreachable` means the store cannot be read. Set
`LITESTREAM_CONFIG=<path to litestream.yml>` in the shell running `agent`.

### Restore on an empty host

1. Complete § 1 (Node, Docker, MinIO with the replica bucket reachable, Litestream, `.env`).
2. Make sure `DB_PATH` does not exist (restore refuses a non-empty host).
3. `set -a; . ./.env; set +a; export LITESTREAM_CONFIG=$PWD/litestream.yml`
4. `agent restore`: picks the newest replica point (latest txid), restores and integrity-checks it beside
   `DB_PATH`, renames it into place, opens it and prints `elapsed … s; RTO 4 h: met|MISSED`.
   A crash or failed verification leaves no database at `DB_PATH`; re-run.
5. Check out the target tag and run `pnpm deploy`; confirm the bot answers from the restored build.

### Drill log

Record each drill (epic #7 AC / gate B). A restore is done only when the service answers.

| Date                                                                 | Host | Replica age at start | Elapsed (`agent restore`) | Service answered | RTO 4 h |
| -------------------------------------------------------------------- | ---- | -------------------- | ------------------------- | ---------------- | ------- |
| _pending: first drill needs a second host with Litestream and MinIO_ |      |                      |                           |                  |         |

## Notes

- Single-host availability is an accepted POC trade-off (ADR-002): the Mac must stay on. The serverless stack (§ 7) removes it; its AWS steps are unverified.
- Secrets never leave the host; the artifact is a source build with no bundled env file.

### Storage selection

SQLite is the default. To run on DynamoDB set `STORAGE=dynamodb` and `DYNAMODB_TABLE=<table>` (single table, `pk`/`sk` strings, provisioned outside the service); `DYNAMODB_ENDPOINT` points at DynamoDB Local for dev and CI, and AWS credentials/region come from the standard SDK chain (`AWS_REGION`). The service refuses to start, naming the table, if it does not exist. Litestream backup applies to SQLite only; on DynamoDB `lastBackupAt`, run counts and budget consumption read as "not available". Design: [ADR-010](../.pair/adoption/tech/adr/adr-010-dynamodb-storage-adapter.md).

When upgrading an existing DynamoDB table to Slack thread following, backfill its thread history after the previous writer has drained and before enabling passive replies. With `DYNAMODB_TABLE` set to the existing table and AWS credentials for that table:

```bash
pnpm exec turbo run build --filter=@learnn/storage-dynamodb
node packages/storage-dynamodb/dist/backfill-input-history.js
```

The command is safe to rerun. Fresh tables index all inputs as they arrive.

#### Changing the DynamoDB input claim protocol

[#181](https://github.com/foomakers/foo-tag/issues/181) requires a maintenance window on upgrade **and** rollback (ADR-010). A pre-#181 worker reads canonical input state only and cannot see claim markers. Never run mixed versions, and never revert the worker alone.

1. Pause ingress, direct producers and DLQ redrives; drain the outgoing matched workers/runners and their queues. Verify visible, delayed and in-flight queue counts are zero, no active runs/checkpoints or unresolved deliveries remain, all in-flight DynamoDB requests/retries have ended, and no writer can restart. Stop all workers/runners, schedulers and other writers before continuing. Retain the secured backup and record the pre-cutover canonical input counts, delivery/history state and pending queue evidence. Keep this maintenance boundary until verification and restart are complete.
2. For upgrade, deploy the marker-aware version as a matched set and verify state before resuming ingress. Existing inline leases are readable by the new worker, but do not carry an unresolved lease across the maintenance boundary. No claim migration is needed in this direction.
3. For rollback, resolve any uncertain consumption with delivery/audit evidence. Recover only leases proven safe to retry using the marker-aware worker with ingress paused; then drain and stop it again. Do not retry uncertain work merely to clear a lease. Run the following from the **marker-aware release** against the intended table, using the maintenance identity. The CLI attestation is not a remote process lock: the operator must have already verified the stop/drain boundary in step 1. The dry-run refuses active claims, active inline leases, unresolved consumed inputs and malformed or ambiguous rows without writing. Record its count before applying.

   ```bash
   pnpm exec turbo run build --filter=@learnn/storage-dynamodb
   node packages/storage-dynamodb/dist/rollback-input-claims-cli.js --writers-drained --dry-run
   # Only after the verified dry-run and separately authorized maintenance execution:
   node packages/storage-dynamodb/dist/rollback-input-claims-cli.js --writers-drained --apply
   node packages/storage-dynamodb/dist/rollback-input-claims-cli.js --writers-drained --dry-run
   ```

   The apply step conditionally deletes only #181 released/closed marker items, checking their canonical registration (or absent input index for deleted registrations) and marker version. It verifies the canonical input partition is unchanged and marker-free. It does not automatically recover leases, alter canonical inputs/history/index/queue data, or stop/restart infrastructure. Any conflict or interrupted cleanup: keep writers stopped, investigate, re-run the dry-run and resume only when the boundary is proven safe. A repeated successful dry-run must report zero markers; do not start legacy readers on a partially cleaned database.
4. Before rollback restart, compare canonical input and history/delivery/queue evidence to step 1 (accounting for the explicitly resolved/recovered work in step 3). Verify no claim markers or unresolved deliveries remain. Deploy the previous matched worker/runner set without reopening ingress, verify legacy-readable state/counts and queued work, then resume traffic. Abort on mismatch. Never start a legacy writer while the marker-aware worker or any unfinished request may still run.

The protocol and marker-only cleanup are covered by disposable DynamoDB Local tests, including 100 large inputs, interrupted cleanup, refusal and canonical/queue/history parity. Real AWS maintenance execution has **not** been exercised or authorized by this change.

## 6. EC2 host via CDK (`apps/infra`)

One stack per provider: `FooTag-docker-pi`, `FooTag-managed-agents`. No inbound ports, no NAT.

```bash
pnpm --filter @learnn/infra synth -c instanceType=t4g.large -c volumeGib=50 -c ref=v1.2.3
```

Context keys include `instanceType`, `volumeGib` (positive integer), `repoUrl`, `ref` and
[`patchRetentionDays`](#named-sandbox-patches).

1. Before deploy, create the SecureStrings `/foo-tag/<provider>/env` (full `.env` content, § 1.5;
   `SANDBOX_PROVIDER` is appended by the host) and `/foo-tag/<provider>/clone-token` (read-only
   GitHub token for `repoUrl`, private repo). Secrets never enter the template or user data.
2. `pnpm --filter @learnn/infra exec cdk deploy FooTag-<provider>`. The host clones the repo,
   builds the service and runs it as `foo-tag.service` (check with SSM Session Manager).
3. Emulator (no AWS credentials): start a local AWS emulator on `AWS_ENDPOINT_URL`
   (default `http://localhost:4566`), then `pnpm --filter @learnn/infra deploy:local` (the `emulator.test.ts` integration test runs when `AWS_ENDPOINT_URL` is set).
   Docker and systemd do not run inside emulated EC2: bootstrap (AC3/AC4) needs a real host.

### 6.1 Standalone EC2 skill smoke test

For [#121](https://github.com/foomakers/foo-tag/issues/121), the service integration test
uses simulated Docker/pi RPC and a recording Slack publisher. CDK tests check the generated
bootstrap for both providers. The owner excluded real EC2/systemd verification from #121,
and it was not performed. Live Slack and provider checks remain deferred.

Use this procedure for a separately authorized live smoke test.

1. Use an isolated Slack test channel and an allowlisted operator. Bind the host to a repo
   and revision with a read-only `smoke` skill that returns a recognizable marker. Configure
   one test host at a time, or use separate Slack test apps. Check the provider settings in
   § 1 before boot, including the pinned `PI_IMAGE` for Docker-pi and the agent and environment
   IDs for Managed Agents. Check that no channel override selects the other provider.
2. Boot the host using § 6 and connect through SSM Session Manager. Check
   `systemctl is-enabled foo-tag.service` and `systemctl is-active foo-tag.service`.
   In `journalctl -b -u foo-tag.service`, verify `foo-tag service started` and confirm the
   configured channel has no `sandbox.unavailable` startup event.
3. In Slack, post `@<bot> run smoke: host-<provider>-<unique-id>`. Confirm the skill completes
   and the marker appears once as a reply in the original thread. Correlate it with a Docker
   container run using the configured image, or a completed Managed Agents session, as applicable.
4. Repeat for the other provider. Record the deployed revision, provider, UTC run time,
   redacted service and provider evidence, and the Slack thread link in the deployment record.

## 7. Serverless stack (`FooTag-serverless`)

Lambda + SQS FIFO + DynamoDB ([ADR-011](../.pair/adoption/tech/adr/adr-011-lambda-sqs-fifo-transport.md)). Only the emulator path was exercised; real-AWS steps below are **unverified**.

1. Create SSM SecureString `/foo-tag/serverless/env` (unverified on AWS) as a JSON object of strings.
   Include `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` (placeholder, unused on Lambda),
   `SLACK_SIGNING_SECRET`, `SLACK_BOT_USER_ID`, `SLACK_BOT_NAME`, `ANTHROPIC_API_KEY`,
   `ANTHROPIC_MODEL` and the `FOO_TAG_*` channel bindings. To connect Slack and the first provider
   from the console instead, leave their keys out and follow [§7.12](#712-guided-setup-from-the-console-adl).
   Add both GitHub App fields. For other
   [AI providers](#ai-providers-and-models), add their keys and `FOO_TAG_PROVIDERS` as a JSON string.

   ```json
   {
     "GITHUB_APP_ID": "<numeric app id>",
     "GITHUB_APP_PRIVATE_KEY": "<PEM with \n line breaks>"
   }
   ```

2. `pnpm build` (the deploy uploads `apps/console/dist` as it is), then `pnpm --filter @learnn/infra exec cdk deploy FooTag-serverless` (emulator: `deploy:local`, verified).
3. Set the Slack Request URL (Event Subscriptions and Interactivity) to the `IngressUrl` output (unverified). An app created from the [guided setup](#712-guided-setup-from-the-console-adl) already has it.
4. Rollback: `cdk destroy FooTag-serverless` (table is retained), then point Slack back to Socket Mode on the host (unverified).
5. Long runs ([ADR-013](../.pair/adoption/tech/adr/adr-013-managed-agents-runs-across-invocations.md)): a run past one invocation checkpoints in DynamoDB and continues through the queue. Cap: `maxRunMinutes` (default 60), set with `-c maxRunMinutes=<n>` at deploy (env `MAX_RUN_MINUTES`); over it the run is interrupted and the thread gets "run too long".
6. Lambda reads skills through the GitHub Contents API with the repository's read grant. To roll
   back, first remove the App saved in the console, if any ([§7.10](#710-github-app-from-the-console-adr-020)), then remove both App fields from the SecureString and restore `GITHUB_TOKEN` for reads,
   `ANTHROPIC_GITHUB_READ_TOKEN` for private mounts and `GITHUB_ISSUES_WRITE_TOKEN` for refinement
   writes. Replace warm worker environments so bootstrap reloads the SecureString. Verify a read,
   a private mount and an issue update. If a run is stuck, check its checkpoint before redelivery
   or cleanup.
7. Unverified: everything in 5–6 on real AWS and against a real Managed Agents session (only fakes and the emulator were exercised).

### 7.1 docker-pi runner ([ADR-012](../.pair/adoption/tech/adr/adr-012-ec2-runner-docker-pi.md))

Only CDK synth and the emulator were exercised; every AWS step below is **unverified**.

1. SSM SecureStrings (unverified): `/foo-tag/serverless/env` (also read by the runner; add `ANTHROPIC_API_KEY`, `PI_IMAGE` and the Connector keys named by `keyRef`; for Managed Agents `ANTHROPIC_AGENT_ID` and `ANTHROPIC_ENVIRONMENT_ID`) and `/foo-tag/serverless/clone-token` (repository read token, used only at first boot).
2. Two independent idle timers ([ADR-025](../.pair/adoption/tech/adr/adr-025-sandbox-outlives-its-run.md)):

   | Timer             | Where                                                                                                 | Default | Starts                                                 | Ends                                |
   | ----------------- | ----------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------ | ----------------------------------- |
   | Auto-stop         | Each pi environment, **Ambienti** → **Auto-stop (minuti)**, 0–240; applies to sandboxes created later | 30      | When a run of the thread ends                          | The container and its unsaved files |
   | `idleStopMinutes` | CDK context                                                                                           | 5       | When the last container stopped and the queue is empty | The runner instance                 |

   With the defaults the instance powers off about 35 minutes after the last run. Auto-stop 0, or no environment, ends the container with its run. Between runs a container has no process and no valid capability. At four containers a new start stops the one idle for longest. A restart of `runner.service` removes the containers recorded before it.

   Other optional CDK context: `runnerInstanceType` (default `t4g.medium`), `volumeGib` (30), `repoUrl`, `ref`.

3. First boot (unverified): `cdk deploy` starts the instance; user data installs Docker/Node, clones the repo, builds `@learnn/service`, enables `runner.service`. It stops itself after `idleStopMinutes` without containers. Check `journalctl -u runner.service` via SSM Session Manager. On an existing stack, follow the [stop protocol cutover](#changing-the-runner-stop-protocol) when upgrading or rolling back across FOO149-05.
4. Start latency (unverified): with the instance stopped, trigger a skill run; measure from the Slack message to the first thread reply (PRD target 60 s p95). Record the numbers here.
5. On the instance, build the image named by `PI_IMAGE` ([steps](https://tag.foomakers.com/docs/operations/sandbox-docker#steps)). Without it every pi run answers that the sandbox is unavailable (unverified).
6. A thread whose environment uses pi or Claude Code hands its skills and code requests to the runner with a snapshot of that environment. The runner reads the provider and Connector keys saved in the console (`KEYS_PATH`); its role may read `keys/provider/*`, `keys/connector/*` and `keys/github-app/*`. No key is in the request, which carries the member id, thread context and plugin selection. Deploy worker and runner together: an older runner refuses a conversation request, and a request from an older worker runs without Connector tools. A runner from before ADR-025 ignores the thread context. Claude Code runs once without Connectors, plugins or container reuse.
7. Connectors in pi sandboxes ([ADR-022](../.pair/adoption/tech/adr/adr-022-connectors-in-sandboxes.md)): to check them, ask for a code change that needs a granted read, then look at the call audit. To stop them, take the channel off its Connectors: a running sandbox is refused at its next call. A crash can leave stale `conn-*` and `model-*` folders in the temporary directory: delete them when no sandbox remains. Real servers and AWS are unverified.
8. Network rules ([ADR-026](../.pair/adoption/tech/adr/adr-026-sandbox-network-rules.md)): an org admin sets **Rete** on **Ambienti** for later pi and Managed Agents starts. Claude Code has no egress socket. `Nessuna` is the default of a new environment. `Senza regole (come prima)` is the earlier behaviour: no network on pi, `ANTHROPIC_ENVIRONMENT_ID` on Managed Agents. Deploy worker and runner together: an older one cannot read an environment with rules.
   - A kept sandbox retains its initial network rules. Stop it before testing edits. An idle pi proxy refuses connections.
   - Owner check, per agent and level: call an allowed and a blocked host. pi answers 403 and logs `sandbox.egress.denied` with run, host, port and reason. On Managed Agents the call fails at Anthropic; look for `sandbox.network.applied` in the worker log.
   - pi reaches public addresses only, on ports 80 and 443, through `/run/egress-proxy.sock`. On the runner, instance metadata is always refused.
   - Nothing starts: the egress socket could not open, its self-test failed, or Anthropic did not confirm the rules.
   - With network rules and a setup script, Managed Agents needs a separate turn. A blocked command, a modified command or no confirmed Bash result within 60 seconds stops the start. Check the setup turn in Anthropic. The task and thread locks wait for success.
   - A crash can leave stale `egress-*` folders in the temporary directory: delete them when no sandbox remains.
   - Before a downgrade, choose `Senza regole (come prima)` for each pi and Managed Agents environment. For Claude Code, open each environment and press **Salva** to clear any hidden rules. Delete unused `foo-tag <environment id>` environments in the Anthropic account after stopping their sessions. If you restore the rules and Anthropic returns 404 for a saved ID, the service tries once to create a new environment. It verifies the rules before saving the new ID and opening a session.
   - Real Anthropic environments and AWS are unverified.
9. Going back to a version before ADR-025 (commands exercised on DynamoDB Local only): it refuses environments that have an auto-stop time, and then no sandbox starts. First remove the field from each pi environment, with `<id>` from the first command:

   ```sh
   aws dynamodb query --table-name "$TABLE" --consistent-read \
     --key-condition-expression 'pk = :pk AND begins_with(sk, :env)' \
     --expression-attribute-values '{":pk":{"S":"ENVIRONMENTS"},":env":{"S":"ENV#"}}' \
     --query 'Items[].sk.S'
   aws dynamodb update-item --table-name "$TABLE" \
     --key '{"pk":{"S":"ENVIRONMENTS"},"sk":{"S":"ENV#<id>"}}' \
     --update-expression 'REMOVE doc.autoStopMinutes' \
     --condition-expression 'attribute_exists(pk)'
   ```

10. Rollback: move the environments to Managed Agents (**Ambienti**); `cdk destroy FooTag-serverless` removes runner resources (table retained).

#### Changing the runner stop protocol

Upgrade and rollback across this boundary require a maintenance window. Deploy the Lambda
worker and the EC2 `runner.service` as a pair before reopening traffic. An existing EC2 volume
keeps its first-boot checkout and build across instance restarts.

| Release                      | Stop partition    | Sort key                        |
| ---------------------------- | ----------------- | ------------------------------- |
| Before #149                  | `RUNNER_STOPS`    | `[channelId, threadTs]`         |
| #178 reviewed head `7b06ac3` | `RUNNER_STOPS`    | `[teamId, channelId, threadTs]` |
| FOO149-05 fix                | `RUNNER_STOPS_V2` | `[teamId, channelId, threadTs]` |

The fixed pair reads and writes `RUNNER_STOPS_V2` only. Each stop request uses one partition.
A two-part key carries no workspace identity, so it cannot be migrated
to the scoped format. The reviewed head shares the original partition with pre-#149 runners.
Keep those versions apart even when both precede the fix.

1. Pause ingress and any direct producers or DLQ redrives. Leave the outgoing worker and
   runner running as a matched pair to finish queued work and its stops. Verify both the
   worker FIFO and runner queue have zero visible, invisible and delayed messages. Check
   the DLQs for unresolved work, wait for invoked workers to finish, and confirm the runner
   has no active jobs or containers. Queue counts alone are insufficient.
2. Verify both stop partitions are empty on the retained table. Set `TABLE` to the worker's
   `DYNAMODB_TABLE` in the deployment account and region. Each query below must return `0`.

   ```sh
   for partition in RUNNER_STOPS RUNNER_STOPS_V2; do
     aws dynamodb query --table-name "$TABLE" --consistent-read \
       --key-condition-expression 'pk = :pk' \
       --expression-attribute-values "{\":pk\":{\"S\":\"$partition\"}}" \
       --no-paginate --limit 1 --query Count --output text
   done
   ```

   If there are rows left, inspect their exact `pk` and `sk`. Drain legacy rows with their
   corresponding generation while its runs still exist. If versions were already mixed or
   both key shapes are present in `RUNNER_STOPS`, keep traffic paused and reconcile live runs
   on the owning host before allowing either consumer to poll that partition again. Once
   every associated run has ended and writers are quiescent, record and remove any stale rows
   by exact primary key, then repeat both checks. Never copy or reissue a stored stop across
   versions. It could hit a later run in the same thread.

3. Keep ingress paused. Disable the worker's SQS event source mapping and wait for it to
   reach `Disabled`. Stop `runner.service` and ensure the old build cannot boot again. Deploy
   from the target commit with `-c ref=<target-commit>`. On a retained instance, use SSM to
   check out that same commit in `/opt/foo-tag/app` and rebuild with `pnpm install --frozen-lockfile`
   and `pnpm turbo run build --filter=@learnn/service...` before restarting the service.
   Verify the Lambda update completed and the runner is executing the build from the target SHA.
4. Recheck both partitions with traffic still paused. Enable the event source mapping and
   admit a controlled canary. Start a docker-pi run and send `stop` while it is active. Verify
   the container stops once and the stop row clears. Reopen traffic after the canary passes.

For rollback, repeat the same sequence in reverse, draining the fixed pair before restoring
a matched previous pair. Keep the table and queues. A pre-#149 pair lacks workspace-scoped
job lookup, so keep docker-pi disabled on that rollback if the stack serves multiple workspaces.

### 7.2 Web console and Google sign-in ([ADR-015](../.pair/adoption/tech/adr/adr-015-web-console-and-identity.md))

The console ships with `FooTag-serverless`. Exercised: CDK synth, deploy on the emulator, the API Lambda before and after configuration. **Unverified**: real AWS (CloudFront included) and a live Google sign-in.

1. Deploy the stack (§7, step 2; its `pnpm build` builds the console site) and read the `ConsoleUrl` output. Until step 4 the console refuses every sign-in and asks to retry; chat is unaffected.
2. In the Google Cloud project of the company Workspace, set the OAuth consent screen to **Internal**.
3. Create an OAuth client ID of type **Web application** with exactly one authorized redirect URI: `<ConsoleUrl>/api/auth/callback`.
4. Add to the `/foo-tag/serverless/env` JSON, keeping the other keys:

   | Key                            | Value                                                                                  |
   | ------------------------------ | -------------------------------------------------------------------------------------- |
   | `CONSOLE_GOOGLE_CLIENT_ID`     | client ID of step 3                                                                    |
   | `CONSOLE_GOOGLE_CLIENT_SECRET` | client secret of step 3                                                                |
   | `CONSOLE_COMPANY_DOMAIN`       | primary Workspace domain, e.g. `example.com`                                           |
   | `CONSOLE_URL`                  | the `ConsoleUrl` output: `https`, no path or trailing slash                            |
   | `CONSOLE_SESSION_HOURS`        | optional, whole hours, default `8`                                                     |
   | `FOO_TAG_ORG_ADMINS`           | emails of the first org admins, comma-separated ([§7.4](#74-org-admins-and-roles-adl)) |

   An unconfigured console picks the values up without a redeploy. A configured one keeps the values it loaded until its Lambda restarts, and `cdk deploy` does not restart it when only the SSM value changed: after a change or a secret rotation, update the function's configuration (for example an environment variable) to replace the running containers.

5. Owner check, in a private window:
   - `ConsoleUrl` shows the sign-in page; a company account enters and sees its name.
   - a personal Google account gets "Accesso rifiutato".
   - after **Esci**, the back button and a reload return to the sign-in page.
   - `curl -i <ConsoleUrl>/api/session` without a cookie answers `401`.

![Console sign-in page with the "Continua con Google" button](../apps/website/public/images/console/sign-in.png)
![Refusal page for an account outside the company domain, with "Usa un altro account"](../apps/website/public/images/console/access-refused.png)

- "Accesso non riuscito" or a `503`: a `CONSOLE_*` key is missing or invalid, another key of the JSON is invalid (the console loads the whole service configuration), or Google or DynamoDB did not answer. Retrying is safe.
- `redirect_uri_mismatch` from Google: the URI of step 3 differs from `CONSOLE_URL` + `/api/auth/callback`.
- Without a valid session a page redirects to the sign-in and then back to the requested link; the API answers `401`. Sessions last 8 hours from sign-in, with no renewal.
- Someone who leaves the company keeps an open session until it expires (at most 8 hours by default).
- Rollback: redeploy a version without the console. Its resources are removed; chat, table and queues stay.
- Emulator: `deploy:local` runs a real Lambda to upload the site, so the emulator container needs the Docker socket (`-v /var/run/docker.sock:/var/run/docker.sock`).

### 7.3 Link chat users to Google accounts ([ADL](../.pair/adoption/decision-log/2026-12-24-account-link-confirmation.md))

Needs the console of §7.2. **Unverified**: real AWS, live Slack and Telegram.

1. Generate a key: `openssl rand -base64 48`.
2. Add it to the `/foo-tag/serverless/env` JSON, keeping the other keys. Any other service host that answers `link` needs the same values in its env file, plus the stack's table (`STORAGE=dynamodb`).

   | Key                | Value                                 |
   | ------------------ | ------------------------------------- |
   | `LINK_SIGNING_KEY` | the key, at least 32 characters       |
   | `CONSOLE_URL`      | already set in §7.2                   |
   | `LINK_TTL_MINUTES` | optional, whole minutes, default `10` |

3. Restart what already loaded the parameter: worker and console Lambdas (§7.2, step 4), hosts.
4. Owner check: `link` in a thread → open the address → **Conferma utente chat** → **Confirm** in the thread. `link` again names the account. `unlink` → confirm → `link` offers a new address.

![Console page asking to link a Slack user to the signed-in Google account](../apps/website/public/images/console/link.png)
![Console page after the web confirmation, sending the user back to the chat](../apps/website/public/images/console/link-sent.png)

- `link` says linking is not configured: the key is missing or shorter than 32 characters, or `CONSOLE_URL` or `LINK_TTL_MINUTES` is invalid. Chat keeps working.
- No question appears in the thread after the web confirmation: check the worker log and the DLQ. The address is spent: ask for a new one with `link`.
- Rotating the key voids the addresses not yet used; existing links stay.
- Disable: remove `LINK_SIGNING_KEY` and restart. Links stay stored and `unlink` still works.
- Rollback: a version without the feature ignores the stored links; no data migration to undo.

### 7.4 Org admins and roles ([ADL](../.pair/adoption/decision-log/2026-12-24-org-admin-and-roles.md))

Needs the console of §7.2; channel admins also need §7.3. **Unverified**: real AWS and live Google sign-in.

1. Before the first sign-in, add `FOO_TAG_ORG_ADMINS` (for example `ada@example.com,bruno@example.com`) to `/foo-tag/serverless/env`. A console already configured must restart (§7.2, step 4).
2. The console stores the list once, at its first start with a nonempty one. Later starts and later lists write nothing.
3. Those people sign in (again, if they already were) and become org admins. Each email counts for one account, once.
4. Owner check on `ConsoleUrl/utenti`:
   - the list shows every account that has signed in, its linked clients and its highest role;
   - removing the only org admin answers "Deve restare almeno un admin org.";
   - give org admin to a second account: its next request opens the page, without a new sign-in;
   - remove it again: its next request is refused.

- Hand off: make the new org admin first, then remove the old one.
- "Serve un account chat collegato": the person writes `link` in that client (§7.3), then retry.
- Nobody on the list can sign in (for example a typo): delete the item `pk = ORG_ROLES`, `sk = ORG` of the table, fix the variable, restart the console. This removes every org admin; channel grants stay.
- Rollback: a version without the page ignores the org admins; channel admin grants stay valid for chat and CLI.

### 7.5 Providers and Connectors from the console ([ADR-018](../.pair/adoption/tech/adr/adr-018-console-managed-secrets.md))

Needs the console of §7.2 and an org admin (§7.4). Exercised: API handler, both stores, CDK synth, pages in a browser with synthetic data. **Unverified**: real AWS, live providers and MCP servers.

| What         | Where                                                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keys         | One SSM SecureString each: `/foo-tag/serverless/keys/provider/<id>`, `/foo-tag/serverless/keys/connector/<id>`                                            |
| Console role | `ssm:PutParameter` on that path, no read (exceptions: [§7.10](#710-github-app-from-the-console-adr-020), [§7.12](#712-guided-setup-from-the-console-adl)) |
| Worker role  | `ssm:GetParameter` on that path, no write                                                                                                                 |
| Store        | Reference with the parameter version, last 4 characters, settings. Never a key                                                                            |
| Worker cache | At most 60 seconds per key; settings are read on every request                                                                                            |

1. Deploy the stack (§7, step 2): it creates the roles and sets `KEYS_PATH`. No parameter has to be created by hand.
2. Owner check on `ConsoleUrl/provider-ai`:
   - add a provider key: the page shows `••••` and its last 4 characters;
   - replace it with a wrong key: the form says that it was refused and that the previous one stays in use;
   - set the price of each new model in the stack's table: `STORAGE=dynamodb DYNAMODB_TABLE=<table> AWS_REGION=<region> agent budget set-tariff <model id> <input> <output>`, with AWS credentials that can read and write the table. Without `STORAGE=dynamodb` the command writes SQLite, which the worker never reads;
   - set a cap on the page, then ask something in a thread.
3. Owner check on `ConsoleUrl/connectors`: enable Linear with one read tool for one channel. A thread there uses it; a thread in another channel does not. Leave its write tools unticked and ask the thread to create an issue: none is created ([walkthrough](https://tag.foomakers.com/docs/getting-started/walkthrough#3-see-a-write-denied)).

![Form after a refused key replacement: the previous key, shown by its last 4 characters, stays in use](../apps/website/public/images/console/provider-refused.png)
![Panel of a synthetic Connector: one read tool enabled for one channel](../apps/website/public/images/console/connector.png)

- **Failed replacement**: the previous key keeps working. A version written to SSM without its reference saved is never used.
- **"chiave scaduta"**: the server answered 401 to the saved key. Save a new one: an accepted key makes the Connector available again.
- **After a replacement**, revoke the old key at its vendor: SSM keeps earlier versions of a parameter.
- **Service host outside the stack** on the same table (for example the one that polls Telegram): it follows the saved settings but cannot read the saved keys. It needs its own provider keys in the environment; Connectors with a saved key answer that no key is configured.
- **Changes** are logged as `console setting saved` with actor, target and field names.
- **Rollback**: remove the settings routes (`/api/providers`, `/api/connectors`, `/api/subscriptions`) or deploy the previous version. The worker still seeds from `FOO_TAG_PROVIDERS` and `FOO_TAG_CONNECTORS` what the console never saved. To give a saved item back to the environment, delete it from the table (`pk = CONFIG`, `sk = PROVIDERS` or `sk = CONNECTOR#<id>`) and replace the warm workers. Provider caps stay: change them with `STORAGE=dynamodb DYNAMODB_TABLE=<table> AWS_REGION=<region> agent budget set-cap <provider> <micro-dollars>`.

#### OpenCode Go subscriptions

**Disabled in this release.** No credential or deployment change is needed. The console lists Go read-only. Production has no Go transport, so a stored row or a direct request cannot turn it on. The [pi contract](./docker-pi-contract.md#opencode-go-for-pi-170) uses local fixtures. The owner decision of 2026-12-26 accepts the disabled delivery scope of #170 and defers real-provider acceptance to [#216](https://github.com/foomakers/foo-tag/issues/216). The probe, headers, provider limits, billing and terms remain unverified; no live test or activation is authorized by this decision.

[ADR-028](../.pair/adoption/tech/adr/adr-028-environment-subscriptions.md) limits the design to a Go or Go Plus workspace service account for the organization's own work. Exclude Go Teams service accounts. The operator must verify the plan, terms and **Use balance** off separately. The key check cannot establish them. FooTag refuses Claude Free, Pro and Max, Claude subscription tokens, Codex via ChatGPT and unlisted providers.

Claude Code and Codex personal subscriptions are disabled by default. See the [shared runner rollout and rollback](./personal-subscriptions.md#shared-runner-rollout) for the host controls, eligibility and provider gates.

`GET /api/providers` includes the subscription ID. The editable `subscription` view is absent by default. The console checks the org-admin role and the request origin before accepting `POST /api/subscriptions`. A valid Go save without a transport returns `503` without probing or writing anything.

The following walkthrough uses synthetic data in an offline fixture.

1. As an org admin, open **Provider AI → OpenCode Go → Modifica**. Supply a fixture key on first save or replacement, one or more distinct model IDs, and the on/off setting. A replacement goes through one check before the secrets port writes a new version. The console shows only the last four characters. Leave the key blank to keep it.
2. Try the unsupported Claude subscription fixture. Expect a named refusal and no change. A rejected key, unavailable provider, failed settings write or missing admin role also leaves the previous settings effective.
3. In **Ambienti**, select **pi**, **OpenCode Go** and a listed model. Save the environment. Only a bound pi sandbox can use this path. Chat, thread model overrides, Claude Code and Managed Agents cannot. The host injects the key after authorizing the run. The container receives only a local model route and a temporary capability.

![OpenCode Go settings showing the saved hint and allowed model](../apps/website/public/images/console/subscription.png)

![The form explains why a Claude subscription token is refused](../apps/website/public/images/console/subscription-refused.png)

![OpenCode Go and a default model selected for a pi environment](../apps/website/public/images/console/environment-subscription.png)

Activation saves zero prices with the settings. FooTag meters reported tokens at zero spend with no monthly cap. Spending limits do not block this route. A missing tariff still blocks generation. A provider limit or revoked key fails the run without retrying on a paid route.

**Rollback.** Switch off the subscription. A running job can finish, and **Ambienti** flags the binding as invalid. Explicitly rebind each affected environment to an enabled API-key provider and model before starting a new run or downgrading.

### 7.6 Tune a thread from the chat ([ADL](../.pair/adoption/decision-log/2026-12-24-tune-link-and-save.md))

Needs §7.2 and §7.3: same signing key and `LINK_TTL_MINUTES`, no new secret. The deploy lets the console role read the `THREAD_SETTINGS` partition. **Unverified**: real AWS, live Slack and live Telegram.

1. Owner check: `tune` in a thread → open the link → change the effort → **Salva**. The bot notes the change in the thread, and the next answer uses it.
2. Save again without a change: no new note. Choose the default and save: the note shows the return to the default.
3. Refusals, each showing "Link non valido" and changing nothing: another Google account, a link older than 10 minutes, a user removed from the allowlist. `tune` gives a new link.

- "Salvataggio inviato" but no note: nothing was different, or the worker refused the save (`tune.refused` in its log) or could not finish it (worker log and DLQ).
- `tune` says linking is not configured: see §7.3.
- Rollback: a version without the `tune` routes stops new changes, but saved models and efforts stay in effect until cleared with `model default` and `effort default`. A version older than #159 ignores a saved Connector selection: the thread is back to the channel default, or to every Connector enabled for the channel without one.

### 7.7 Dashboard ([ADL](../.pair/adoption/decision-log/2026-12-24-dashboard-running-work.md))

Needs the console of §7.2; members see their threads after §7.3. No setup and no new key. **Unverified**: real AWS, the attribute condition of the console role included, and live client probes.

- The page reads once when it opens and changes nothing. Reload it to refresh.
- **Degradato** names what did not answer: Slack (`auth.test`), Telegram (`getMe`) within 3 seconds, or the storage. A client is asked only if configured. Check its token first.
- "Non disponibile" on a card: that read failed and the others did not. On every card, check the console role: it needs the partitions listed in `apps/infra/src/serverless-stack.ts`.

![Dashboard with the service degraded because Telegram and the storage did not answer: costs are "Non disponibile", threads and alerts still show](../apps/website/public/images/console/dashboard-partial.png)

- Errors count the operations recorded as failed or uncertain in the last 24 hours. An uncertain write needs a check in the tool: [uncertain Connector writes](#uncertain-connector-writes).
- "Run bloccato" is a budget refusal of today. It stays listed until midnight Europe/Rome, even if a later request of the thread passed.
- A run whose process died stays listed as running for up to 24 hours. Runs already waiting when this version is deployed appear from their next step.
- Owner check: open `ConsoleUrl` as an org admin and as a member while a thread runs. Both see the same costs; the member sees only threads where they wrote to the bot.
- Disable: remove the `GET /api/dashboard` route and redeploy. The page then says it is unavailable and no data changes. Run records expire by themselves.

### 7.8 Channels linked from the console ([ADL](../.pair/adoption/decision-log/2026-12-24-link-channels-from-console.md))

Needs the console of §7.2 and an org admin (§7.4). Steps for admins: [link a channel](runbook-onboarding.md#link-a-channel-from-the-console). **Unverified**: real AWS, live Slack and Telegram.

The bot now acts in the channels **stored in the table**, not in those of `FOO_TAG_CHANNELS`. The variable still adds and updates its own entries at start, and still gives repository and tracker.

1. **Before the first deploy of this version**, list the stored channels. One removed from the variable in the past becomes active again for whoever still has a grant there:

   ```bash
   aws dynamodb query --table-name <table> --projection-expression sk \
     --key-condition-expression 'pk = :p AND begins_with(sk, :s)' \
     --expression-attribute-values '{":p":{"S":"CONFIG"},":s":{"S":"CHANNEL#"}}'
   ```

   Delete the ones you do not want: item `pk = CONFIG`, `sk = CHANNEL#<channel id>`.

2. Add `channels:read` and `groups:read` to the Slack app and reinstall it.
3. Deploy: the ingress role gains `dynamodb:Query` on the `CONFIG` partition, nothing else changes.
4. Owner check: link a channel, add a user, ask there; remove the user, ask again.

- **The bot ignores every channel**: `channel gate closed` in the ingress or worker log means that the bindings could not be read. Check the role and the table. It recovers at the next message.
- **Changes** are logged as `channel linked` and `channel access changed` with actor, channel, action and target id.
- **Disconnect a channel**: no page does it. Remove its users and admins, or delete its item as above and wait 60 seconds. If `FOO_TAG_CHANNELS` declares it, first remove it there, then restart the service or, on Lambda, replace the warm Ingress environments (update the function's configuration and wait for `LastUpdateStatus` `Successful`); only then delete the item. A warm Ingress keeps the old variable and writes a missing declared channel back.
- **Rollback**: without the routes the links keep working. A version older than #176 acts only in the channels of the variable; the links wait in the table.

### 7.9 Environments ([ADR-019](../.pair/adoption/tech/adr/adr-019-environments.md))

Needs the console of §7.2. No new key. The deploy lets the console role reach the `ENVIRONMENTS` partition. **Unverified**: real AWS.

1. The worker seeds the environments at its first start with `SANDBOX_PROVIDER` set, and never again. Until then `ConsoleUrl/ambienti` is empty.
2. Owner check, as an org admin on **Ambienti**: create an environment and make it the org default. Then try a variable `API_TOKEN=x`, and Managed Agents with an OpenAI model sent by a script: both are refused and nothing changes.
3. Pick another one for a channel on **Canali** and a third in Tune. Clear them in order: Tune shows the thread's, then the channel's, then the org's.

- "Non valido": its provider is off or its model is no longer allowed on **Provider AI**. Pick another model. Nothing replaces it meanwhile.
- Sandboxes start from these environments ([ADR-021](../.pair/adoption/tech/adr/adr-021-sandbox-start-from-environment.md)). `SANDBOX_PROVIDER` and `SANDBOX_CHANNEL_PROVIDERS` decide only while none is stored.
- Owner check of a start, one thread per agent: ask for a code change, then send `tune`. Managed Agents shows repository, environment, model and effort locked. pi shows repository and environment; change the effort and ask again: the next run uses it.
- Nothing starts and the thread lists the valid values: the environment is gone, its agent is not set up here, its provider is off or the model is not allowed. A start that fails says that the sandbox is unavailable and locks nothing.
- Back to the variables: clear the environment of every channel, then delete the items of the `ENVIRONMENTS` partition. The variables decide at once; the next start seeds environments from the same variables. A thread that already has a sandbox keeps its environment: continue in a new one.
- Rollback: first set **Ambiente** to `Default org` for every channel on **Canali**, the seeded ones included. An older version cannot read channel defaults that hold an environment, and answers in that channel fail. Stored environments and thread choices are ignored.

### 7.10 GitHub App from the console ([ADR-020](../.pair/adoption/tech/adr/adr-020-console-managed-github-app.md))

Needs the console of §7.2 and an org admin (§7.4). Steps for admins: [GitHub App from the console](runbook-onboarding.md#github-app-from-the-console). Exercised: the drill of step 3 on emulated SSM, DynamoDB Local and a simulated GitHub, without running jobs; API handler, both stores, worker and runner wiring in tests; CDK synth; the page in a browser with synthetic data. **Unverified**: real AWS, a live GitHub App.

| What                    | Where                                                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Key                     | SSM SecureString `/foo-tag/serverless/keys/github-app/<random id>`, new at each save, deleted once replaced or removed |
| Store                   | `pk = CONFIG`, `sk = GITHUB_APP`: App ID and key reference. Never a key                                                |
| Console role            | On that path: write, read (to check the repositories) and delete                                                       |
| Worker and runner roles | `ssm:GetParameter` on that path                                                                                        |
| Effect                  | At most 60 seconds, no restart                                                                                         |

1. Deploy the stack (§7, step 2). Until someone saves an App in the console, the environment keeps working as before.
2. **Runner created before this version**: user data runs only at first boot. Before saving an App, connect with SSM Session Manager, then:

   ```bash
   echo 'KEYS_PATH=/foo-tag/serverless/keys' | sudo tee -a /etc/foo-tag/runner.env
   ```

   Check out the deployed commit, rebuild and restart `runner.service` as in [step 3 of the runner cutover](#changing-the-runner-stop-protocol).

   With the new build but no `KEYS_PATH`, docker-pi runs are refused once an App is saved. With the old build they keep using the environment.

3. Recovery drill, with a **test App**, two repositories bound to two channels and someone who can install the App. Record date, commit and results in the PR or here:
   - install the App on the first repository only, save it in the console: first **Verificato**, second **Bloccato**;
   - ask for repository work in both channels: the first starts, the second answers with the install link;
   - install it on the second, **Riprova**: both **Verificato**;
   - start a long run, save a second key for the same App ID: the run finishes, and 60 seconds later new work passes with the first key deleted on GitHub;
   - paste a key of another App: refused, the active one stays;
   - **Rimuovi**: the source is the environment again and new work passes with it;
   - search the console, worker and runner logs, the table item and the thread for `PRIVATE KEY`, `ghs_` and a line of the key: nothing.

![Confirmation before removing the console credentials: it names the environment App that will answer again](../apps/website/public/images/console/github-app-remove.png)

- **"Credenziali da sostituire"** on the page, "GitHub unreachable" in threads: the active key cannot be read or was deleted on GitHub. Check that the parameter named by the store item exists and that the role can read it, or save the credentials again.
- **Save answers `503`**: SSM or DynamoDB failed, and the console log says which by error name only. The previous App stays in use.
- **`unused key not deleted`** in the console log: the parameter it names is no longer used. Delete it: `aws ssm delete-parameter --name /foo-tag/serverless/keys/<name without the final :version>`.
- **Changes** are logged as `console setting saved` with actor, target `github-app` and field names.
- **Host outside the stack**, `agent doctor` and `agent op` use the environment credentials.
- **Rollback**: **Rimuovi** on the page first, then deploy the previous version, which ignores the item and uses the environment. If the page is not available, delete the item `pk = CONFIG`, `sk = GITHUB_APP`, then the parameter.

### 7.11 Resolve uncertain operations on DynamoDB

1. In the operator shell, set `STORAGE=dynamodb`, `DYNAMODB_TABLE` to the existing Worker table, and `AWS_REGION` to its region. Use your AWS credentials through the default provider chain. Set `DYNAMODB_ENDPOINT` only for DynamoDB Local. The CLI opens the existing table without creating, migrating or seeding it.
2. Scope IAM permissions to the table ARN. `agent status` and the reads in `agent op` require `dynamodb:DescribeTable`, `dynamodb:GetItem` and `dynamodb:Query`. For `agent op`, add `dynamodb:UpdateItem` for conditional state transitions and the audit counter, and `dynamodb:PutItem` for audit entries. A verified `link` and the start of a `retry` each use both write permissions in one transaction, so a denied audit entry changes and sends nothing. [DynamoDB transaction permissions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html)
3. Load the environment-backed Connector keys from `/foo-tag/serverless/env` into the operator shell. Without its key, a Connector write is listed as `Connector unavailable`, with no commands. Keep tokens and keys out of command arguments and output.
4. For MCP Connectors, the CLI uses the definition in DynamoDB. `FOO_TAG_CONNECTORS` in `/foo-tag/serverless/env` supplies the Worker's seed definitions and the SQLite CLI definitions. On DynamoDB, use the key named by the stored definition's `keyRef` in the CLI process environment. For a console-managed Connector, load the pinned SecureString version under `/foo-tag/serverless/keys/` into the environment under that exact reference, such as `connector/linear:3`. Use a loader that preserves `/` and `:` in environment names. The CLI leaves SSM access to the operator. [SSM parameter versions](https://docs.aws.amazon.com/cli/latest/reference/ssm/get-parameter.html)
5. Run `agent status`. Read the operation ID and its suggested commands. Backup age reads `not available` on DynamoDB.
6. To resolve an operation, also load `SLACK_BOT_TOKEN` from `/foo-tag/serverless/env`. Supply your own `SLACK_USER_TOKEN` for that workspace. The CLI verifies both Slack identities and requires a channel admin.
7. Use `agent op <id> link <ref>` if the artifact exists and the Connector can verify it. Use `agent op <id> retry` if the write is absent and idempotent. Run `agent status` again to confirm it cleared. If the service resolved it first, `agent op` records a no-op in the audit.

Exercised on DynamoDB Local with simulated Slack and Connector responses. Real AWS is unverified.

### 7.12 Guided setup from the console ([ADL](../.pair/adoption/decision-log/2026-12-24-guided-setup-state.md))

Needs the console of §7.2 and an org admin (§7.4). Steps for admins: [guided setup](https://tag.foomakers.com/docs/getting-started/setup#guided-setup). Exercised: API handler on both stores, ingress and worker before and after a save, CDK synth, the pages in a browser with synthetic data. **Unverified**: real AWS and a live Slack workspace, in particular whether `auth.test` lists the token scopes and when Slack checks the Request URL.

| What                             | Where                                                                                                            |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Tokens                           | SSM SecureStrings `/foo-tag/serverless/keys/slack/bot-token` and `/foo-tag/serverless/keys/slack/signing-secret` |
| Store                            | `pk = CONFIG`, `sk = WORKSPACE#slack`: bot ID and name, references to the tokens. Never a token                  |
| Console role                     | Writes both. Reads the bot token only, to look channels up and to check the connection for the dashboard         |
| Ingress, runner and worker roles | Ingress reads the signing secret, the docker-pi runner the bot token, the worker both                            |
| Effect                           | At most 60 seconds, no restart. The runner reads the token when it starts                                        |

1. **New installation**: put in `/foo-tag/serverless/env` only the `CONSOLE_*` keys and `FOO_TAG_ORG_ADMINS` of §7.2. No `SLACK_*` key and no provider key: the service starts, and the ingress answers `503` to every Slack request until Slack is connected.
2. **Runner created before this version**: add `KEYS_PATH` and rebuild it as in [§7.10, step 2](#710-github-app-from-the-console-adr-020). Without it the runner keeps the environment token.
3. Owner check, with a workspace where you can install apps:
   - open `ConsoleUrl` as an org admin: it opens on **Setup**, Slack step;
   - **Crea l’app su Slack**: scopes, events and Request URL are filled in; create and install the app;
   - save the bot token and the signing secret: the provider step opens and names the bot;
   - in Slack, **Event Subscriptions → Retry**: the Request URL is verified;
   - open the console in another browser: it opens on the provider step;
   - save the first provider key, then set the price of its models (§7.5, step 2): the summary shows the last 4 characters;
   - [link a channel](runbook-onboarding.md#link-a-channel-from-the-console), allow yourself and ask something there;
   - open `/setup` as a member: refused. `GET /api/setup` answers `403`;
   - search the console, ingress and worker logs and the table item for `xoxb-` and the signing secret: nothing.
4. **Sandboxes** still need `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL` in the environment: Managed Agents runs with that key, and the docker-pi runner does not open a sandbox without it. With a console key only, chat answers and sandbox runs are refused. No [environment](#79-environments-adr-019) is seeded either: after adding the key, create one on **Ambienti** or replace the warm worker.

![Slack step after a token without two permissions: they are named and nothing was saved](../apps/website/public/images/console/setup-slack-refused.png)

- **Installation configured by environment**: setup opens as complete and nothing changes until someone saves. What the console saved then wins.
- **Missing permission** when replacing the token of an older app: add the scopes named by the page, `channels:read` and `groups:read` included, and reinstall the app.
- **Permissions to check by hand**: Slack did not list the token's scopes, so the page saved it and lists them.
- **Failed replacement**: the previous connection keeps working. A version written to SSM without its reference saved is never used.
- **After a replacement**, revoke the old token in Slack: SSM keeps earlier versions of a parameter.
- **Slack down on the dashboard, ingress `503`**: a saved token cannot be read. Check the parameter and the role, or save the tokens again. The environment does not come back by itself.
- **Changes** are logged as `console setting saved` with actor, target `slack` and field names.
- **Host outside the stack**: it has no console and still refuses to start without a chat client and `ANTHROPIC_API_KEY`.
- **Back to the environment tokens**: put the five `SLACK_*` keys in `/foo-tag/serverless/env`, delete the item `pk = CONFIG`, `sk = WORKSPACE#slack`, then replace the warm environments of the three Lambdas.
- **Rollback**: without the routes `GET /api/setup` and `POST /api/setup/slack` the saved tokens keep working. Before deploying a previous version, go back to the environment tokens as above and set `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL`: that version needs them to start and cannot read the saved item.

### 7.13 Plugins from a marketplace ([ADR-023](../.pair/adoption/tech/adr/adr-023-plugins-second-skill-source.md))

Needs the console of §7.2, an org admin (§7.4) and a GitHub App ([§7.10](#710-github-app-from-the-console-adr-020) or the environment). Steps for admins: [skills from plugins](https://tag.foomakers.com/docs/concepts/how-it-works#skills-from-plugins). Exercised: API handler and both stores, worker sync and session request with simulated GitHub and Anthropic, the read-only mount in a real container, the page in a browser with synthetic data. **Unverified**: real AWS, a live marketplace, the live Skills API.

| What           | Where                                                                                                             |
| -------------- | ----------------------------------------------------------------------------------------------------------------- |
| Marketplace    | `pk = CONFIG`, `sk = MARKETPLACE#<owner/name>`: pinned commit, plugins, skills, their Skills API ids and versions |
| Plugin scope   | `pk = CONFIG`, `sk = PLUGIN#<owner/name>#<plugin>`: `off`, `all` or channel ids                                   |
| Managed Agents | Custom skills of the workspace of `ANTHROPIC_API_KEY`, written by the worker                                      |
| pi             | `/tmp/plugins-<id>` on the runner, removed with the job                                                           |
| Roles          | No new permission                                                                                                 |

1. **GitHub App on the marketplace repository**: add it to the installation (**Settings → Applications → the App → Configure → Repository access**). Contents read is enough. Do not add it to a channel: a marketplace is not a working repository.
2. **Runner created before this version**: check out the deployed commit, rebuild and restart `runner.service` as in [step 3 of the runner cutover](#changing-the-runner-stop-protocol). An older runner ignores plugins.
3. Owner check, with a marketplace you can push to, two channels and one environment per agent:
   - add the repository on **Plugins e Agents**: the pin is its latest commit and every plugin is off;
   - switch one plugin on for the first channel: `skills` lists its skills there and not in the second;
   - `run` one of them with the pi environment, then with Managed Agents;
   - push a change to that skill: nothing changes in a new thread;
   - **Aggiorna**, check the comparison, **Fissa**: a new thread uses the change;
   - set the plugin to **Spento**: `skills` lists only repository skills;
   - open `/plugins` as a member: refused. `GET /api/marketplaces` answers `403`.

- **"Managed Agents ha rifiutato…"** on a card: the Skills API refused that skill, for example an uppercase name. pi still runs it. Fix it in the marketplace, then **Aggiorna**. To try again as it is, save the plugin's activation again.
- **The thread names plugin skills the sandbox does not have**, on Managed Agents: they are not registered yet, or were refused. The worker retries a rate limit, a `5xx` or a failed GitHub read for one to two minutes. If the outage lasts longer, the message returns to the queue and is received again after 90 minutes, three times at most. Until then every later sync of that marketplace waits behind it, so saving the activation again does not help. Fix the error shown in the worker log and wait for the next receive. Once the message is in the dead letter queue, save the plugin's activation again.
- **Same message on pi**: the pinned commit cannot be read. Check the App's access and that the commit still exists, then pin another one.
- **Managed Agents set up after the plugins**: save each plugin's activation again, so that its skills are registered.
- **`plugin skills sync not requested`** in the console log: the change is saved but the queue refused the message. Save the activation again.
- **Changes** are logged as `marketplace added`, `plugin scope saved` and `marketplace pinned`, with actor and commit.
- **Rollback**: set every plugin to **Spento**. An older version ignores the items. Custom skills stay at Anthropic, unused.
