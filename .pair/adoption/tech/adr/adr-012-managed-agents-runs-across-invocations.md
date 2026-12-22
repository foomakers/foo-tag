# ADR-012 — Managed-agents runs across Lambda invocations; custom tools instead of tunnel

## Status

Accepted (decision taken in story #140; human approval at PR review, risk:red)

## Date

2026-12-22

## Context

A Lambda worker lives ≤ 15 min ([ADR-011](./adr-011-lambda-sqs-fifo-transport.md)); a Managed Agents session runs server-side and outlives it. Lambda has no `git`, no tunnel for the MCP credential proxy.

## Decision

- **Continuation**: at `remaining − margin` the worker saves a `RunCheckpoint` (session, history cursor, progress ts, run ids, answered tool ids, started-at, posted flag) and enqueues one `kind: 'continue'` message (group = conversation key, dedup id `continue:<runId>:<n>`). No "too long" reply.
- **Resume**: `resumeJob({sessionId, cursor})` replays session history from the cursor, updates the same progress message, posts the result once (`posted` flag), deletes the checkpoint.
- **Cap**: `maxRunMinutes` (env `MAX_RUN_MINUTES`, CDK context `maxRunMinutes`, default 60): over it → interrupt, "run too long" reply, checkpoint deleted. Thread `stop` interrupts and deletes the checkpoint.
- **Checkpoint**: DynamoDB only, in the existing table ([ADR-009](./adr-009-storage-ports.md), [ADR-010](./adr-010-dynamodb-storage-adapter.md)); `RunCheckpointRepository` port, SQLite adapter for the host.
- **Custom tools instead of tunnel**: on Lambda the session gets no `mcp` and only the repository read grant. `requires_action` custom tools are run by the worker, once per `custom_tool_use_id`. Company writes stay service-side. `assertNoKey` holds ([ADR-004](./adr-004-sandbox-provider-abstraction.md)).
- **Skills**: catalogue read through the GitHub contents API (no `git`), pinned to the head commit; `unavailableSkills` removed on Lambda.
- **IAM**: worker may `sqs:SendMessage` to its own queue only.

Revisits `decision-log/2026-11-06-credential-proxy-managed-agents`: no tunnel on Lambda.

## Consequences

- Runs > 15 min end with one result in the thread; crash → redelivery resumes from the stored cursor.
- Managed route cannot be budget-bounded; `maxRunMinutes` limits cost.
- Live Managed Agents cursor semantics verified against a fake SDK only.
