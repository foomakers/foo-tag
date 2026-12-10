# Decision: `agent init|status|doctor` — read-only CLI over per-context read helpers

## Date

2026-11-02

## Status

Active

## Category

Design

## Context

US-39: operator CLI without hand-reading SQLite. Runs/budget/backup read-models (sibling epic-#7 stories) do not exist yet.

## Decision

- Each owning package exports read helpers returning `Readable<T>` (`available: false` when table/column absent) — `readQueueDepth` (collaboration), `readRunCounts`/`readBudgetConsumption` (session), `readUncertainOperations`/`readLastBackupAgeMs` (integrity). Guard lives in `@learnn/shared` (`readIfPresent`).
- Provisional contracts for absent read-models: `runs(status 'running'|'blocked', cost_usd)`, `backups(created_at)`, `inputs.processed`. Sibling stories may adapt the helpers.
- DB opened with `openDbReadOnly` (no migration, no WAL switch); "migrations current" = every table created by shared `MIGRATIONS` plus the `inputs.processed` column exist — i.e. what `apps/service/src/main.ts` applies (`openDb` + `SqliteInputStore`); integrity tables are not service-applied, so not checked.
- Probes via injectable `fetch`: Slack `auth.test`, GitHub `GET /repos/{repo}`, storage `GET $STORAGE_ENDPOINT/minio/health/live` (non-5xx = reachable). `STORAGE_ENDPOINT` is a CLI-only env var.
- Exit: 0 all pass, 1 any failed check, 2 unknown command. `status` exits 0 with "not available" lines.
- Hand-rolled argv dispatch (no Commander dependency).

## Consequences

Live `docker-pi` probe deferred to #6. No secret values printed (Zod paths only).
