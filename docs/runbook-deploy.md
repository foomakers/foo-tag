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
   Set `S3_ENDPOINT` (for example `http://127.0.0.1:9000`; a path prefix is kept), `S3_BUCKET`,
   `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` for the run archive. **Without all four, every run
   fails its save and is marked `checkpoint_failed`; none is reported done.** Create the bucket first.
6. **Sandbox provider** — Export `SANDBOX_PROVIDER=managed-agents` or `SANDBOX_PROVIDER=docker-pi`
   to the service process for skill runs (ADR-004). The deploy tool defaults to `managed-agents`.
   The service can omit the provider only for coordinator-only use with no waiting jobs.
   A channel entry in `SANDBOX_CHANNEL_PROVIDERS` overrides the global choice.
   - For `managed-agents`, start the credential-proxy tunnel (#55) and point
     `CREDENTIAL_PROXY_SOCKET` at its socket.
   - For `docker-pi`, set `PI_IMAGE` to an image available to Docker with `pi@1.4.0`
     on its PATH. The service runs `pi --mode rpc` inside that image.
   - Start the model proxy before the Docker-backed service. Set `PI_MODEL_PROXY_SOCKET`
     to the absolute path of its Unix socket on the host. Docker mounts the socket at
     `/run/model-proxy.sock`. The service checks both Docker settings at startup.
7. **Service restart commands** (optional overrides): `LEARNN_START_CMD` / `LEARNN_STOP_CMD` /
   `LEARNN_BUILD_CMD` let you wire the host process manager (e.g. `launchctl`). Defaults target the
   `@learnn/service` package scripts.
8. **Channel access**. Set [the initial channel admin IDs](../README.md#channel-access) before
   starting the service with this release. A channel with no grants refuses every mention and command.

### Pilot configuration

Optional. Add this key to the host `.env`; the service reads it at start-up.

| Key | Effect when unset |
| --- | --- |
| `GITHUB_ISSUES_WRITE_TOKEN` | Refinements are not written to GitHub. Use a repository-scoped token. It stays on the host and never enters a sandbox. |

- **Distinct secrets.** `GITHUB_ISSUES_WRITE_TOKEN` must differ from `ANTHROPIC_GITHUB_READ_TOKEN`
  and every other service secret.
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

