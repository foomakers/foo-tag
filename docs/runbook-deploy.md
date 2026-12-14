# Runbook: release, deploy and rollback (local macOS host)

POC delivery for LearnnTag: manual from `main` to the local macOS host. See
[ADR-002](../.pair/adoption/tech/adr/adr-002-infrastructure-strategy.md),
[infrastructure.md](../.pair/adoption/tech/infrastructure.md) and
[tech-stack.md § Release](../.pair/adoption/tech/tech-stack.md). Tooling lives in `tools/delivery`
(`pnpm release`, `pnpm deploy`, `pnpm deploy:rollback`).

## 1. Host preparation

Prepare the macOS host once (per infrastructure.md § Prerequisites, Storage, Secrets):

1. **Node + pnpm**: Node `>=22.19.0`, `pnpm@12.15.0` (`corepack enable`).
2. **Docker runtime** (OrbStack or Docker Desktop) — required for the `docker-pi` sandbox provider.
3. **MinIO** (S3-compatible storage) container for DB replication and job output.
4. **Litestream** for SQLite replication.
5. **Env file**: a git-ignored `.env` at the repo root with all keys (Slack, Linear, GitHub App,
   Anthropic, storage). **Never committed, never bundled into the artifact, never mounted into a
   container** (infrastructure.md § Secrets). `.env*` is git-ignored.
   Set `COMMAND_ALLOWLIST` to the comma-separated Slack member IDs allowed to issue `run`, `stop` and
   `resume` in the bound channel. For example, use `COMMAND_ALLOWLIST=U012ABC3456,U078DEF9012`.
   Copy each member ID from their Slack profile. Spaces around IDs and empty entries are ignored.
   **An unset or empty list denies all three commands to everyone.** Restart the service after changes.
6. **Sandbox provider**. Set `SANDBOX_PROVIDER=managed-agents` to enable skill runs. A channel
   entry in `SANDBOX_CHANNEL_PROVIDERS` takes precedence (e.g. `{"C123":"docker-pi"}`).
   The Slack service disables skills if configuration is missing or invalid, or the effective
   provider is `docker-pi`, which the service cannot yet start. For `managed-agents`, ensure
   the credential-proxy tunnel is up (#55) and point `CREDENTIAL_PROXY_SOCKET` at its socket.
7. **Service restart commands** (optional overrides): `LEARNN_START_CMD` / `LEARNN_STOP_CMD` /
   `LEARNN_BUILD_CMD` let you wire the host process manager (e.g. `launchctl`). Defaults target the
   `@learnn/service` package scripts.
8. **Channel access**. Set [the initial channel admin IDs](../README.md#channel-access) before
   starting the service with this release. A channel with no grants refuses every mention and command.

### Pilot configuration (required before first deploy)

Add these keys to the host `.env`. The service reads them at start-up.

| Key | Required | Effect when unset |
| --- | --- | --- |
| `LEARNN_TAG_ALLOWLIST` | Yes | Comma-separated Slack user ids (`U…`/`W…`) allowed to mention the bot. |
| `LEARNN_TAG_ADMINS` | Yes | Comma-separated Slack user ids seeded as allowlist admins. |
| `ANTHROPIC_AGENT_ID` | `managed-agents` | Managed Agents sessions cannot start; the mention gets an open-failure notice. |
| `ANTHROPIC_ENVIRONMENT_ID` | `managed-agents` | Same as above. |
| `ANTHROPIC_GITHUB_READ_TOKEN` | Private repositories | `authorization_token` is omitted from the session repository mount, so only public repositories clone. A private checkout fails closed and publishes nothing. Use a read-only, repository-scoped token. |
| `GITHUB_ISSUES_WRITE_TOKEN` | Issue refinement | Refinements are not written to GitHub. The token stays on the host and never enters a sandbox. |

- **Deny by default.** With `LEARNN_TAG_ALLOWLIST` and `LEARNN_TAG_ADMINS` both unset, every
  mention is refused after deploy, including Q&A and `status`. Set at least one admin before
  restarting the service.
- **Seed once.** The two lists seed the channel's allowlist on the first start with a non-empty
  value. Later edits to the env keys do not change an already seeded channel. A policy read failure
  also denies.
- **Distinct secrets.** `ANTHROPIC_GITHUB_READ_TOKEN` must differ from `GITHUB_TOKEN`,
  `GITHUB_ISSUES_WRITE_TOKEN` and the Anthropic and Slack secrets. If it matches one, the service
  ignores it and treats the read token as unset.
- **Migrations.** The first start with this release creates the allowlist, external operations and
  integrity tables in the SQLite database. Back up (or confirm the Litestream replica) before deploy.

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
   the dogfooding bot on `learnn-com/learnn-tag` answers from the deployed version.

Verify: confirm the bot answers from the new build.

## 4. Rollback (restore the previous version)

After a bad deploy:

```bash
pnpm deploy:rollback
```

- Resolves the previous tag and checks it out, then redeploys it with the **same** deploy mechanics
  and fail-closed guards.
- Refuses when there is no previous tag to roll back to.

Verify: confirm the bot answers from the restored (previous) build.

## 5. Restore on an empty host

No IaC for the POC (infrastructure.md § IaC). To restore on a fresh machine: complete § 1 (host
prep, env file, MinIO/Litestream), restore the SQLite database from the Litestream replica in MinIO,
check out the target tag and run `pnpm deploy`.

## Notes

- Single-host availability is an accepted POC trade-off (ADR-002): the Mac must stay on.
- Secrets never leave the host; the artifact is a source build with no bundled env file.
