# Decision: Where the dashboard reads running work, and what the console may read

## Date

2026-12-24

## Status

Active

## Category

Design

## Context

[#160](https://github.com/foomakers/foo-tag/issues/160) shows running, queued and blocked threads. No run ledger exists: the provisional `runs` table of the [admin CLI decision](./2026-11-02-admin-cli-read-only-surface.md) was never created and the state of a job lives in the memory of its process. The console Lambda could not read any chat partition.

## Decision

- **Derived from what is stored.** A thread is running while one of its inputs is consumed and not completed, or a Managed Agents run is checkpointed. It is queued while an input waits. It is blocked while a budget block of today names it. Budget ids name the thread: docker-pi bills `<team>/<channel>/<thread>/<run or container id>`, each container still its own job.
- **One record for skill runs.** Skills waiting in admission and docker-pi runs on the EC2 runner leave no other trace, so they write a `ThreadRun` (id, thread, state, time): queued, running, then deleted. The write is best effort and never stops a run.
- **24 hours.** Work without a sign of life for 24 hours is not listed: its process is gone.
- **Who sees a thread.** Org admins see all. Everyone else, channel admins included, sees the threads where one of their linked chat users wrote to the bot. The filter runs in the read model, before the answer leaves the API.
- **Failures of a thread follow the thread.** A failure that maps to no known thread goes to org admins only.
- **Client probes.** Service status asks Slack `auth.test` and Telegram `getMe` at each load, with a 3-second limit. This narrows the [ADR-015](../tech/adr/adr-015-web-console-and-identity.md) rule that the console never calls chat APIs: these two read-only checks are the only exception.
- **No text for the console.** The console role queries inputs, operations and checkpoints with an attribute condition: ids, author, state and times, never message text, operation input or run output.

## Alternatives Considered

- **A full run ledger.** Every start and end of every route would need a durable write in the chat path.
- **Counters per thread in the input transactions.** Concurrent replies in a thread would conflict on one item and could fail a chat message.
- **Whole-partition access for the console.** A bug in a public Lambda would expose every conversation.

## Consequences

- A crashed run stays listed as running for up to 24 hours. A Telegram message never picked up stays queued: its id carries no time.
- A failed save of a sandbox run is recorded under the session id, not the thread: only org admins see it.
- The dashboard reads the whole `INPUTS` and `OPS` partitions at each load, as the chat already does for each message (ADR-010, POC volume).
- `runCounts` stays unavailable on DynamoDB.

## Adoption Impact

[ADR-010](../tech/adr/adr-010-dynamodb-storage-adapter.md), [ADR-015](../tech/adr/adr-015-web-console-and-identity.md), `architecture.md`, `infrastructure.md`, `ux-ui.md`, `boundedcontext/session.md` and the deploy runbook updated.
