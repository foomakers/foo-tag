# ADR-010 — DynamoDB storage adapter (single table, AWS SDK v3)

## Status

Accepted (decision taken in story #132; human approval at PR review, risk:red)

## Date

2026-12-21

## Context

[ADR-009](./adr-009-storage-ports.md) put the storage ports in `shared`. Epic #129 moves the host to Lambda + DynamoDB; story #132 adds the second adapter. The decision log entry `2026-12-14-hand-rolled-sigv4-s3-client` kept the AWS SDK out to avoid a dependency for one S3 call; DynamoDB (transactions, condition expressions, marshalling) makes a hand-rolled client unreasonable.

## Options Considered

1. **`@aws-sdk/client-dynamodb` + `lib-dynamodb` (v3), single table `pk`/`sk`, no GSI** (chosen).
2. Hand-rolled SigV4 client: reimplements retries, marshalling, transactions.
3. One table per collection / GSIs: more infra (#133), eventual-consistent GSI reads break read-your-write.

## Decision

- Only `packages/storage-dynamodb` imports the AWS SDK (boundary test). Catalog versions in `pnpm-workspace.yaml`. Revisits the SigV4 decision for DynamoDB only; S3 stays hand-rolled.
- **Keys**: one partition per collection (`pk`), one item per entity (`sk`); integer ids and `seq` zero-padded to 12 digits so `sk` order is numeric order. Counters via `UpdateItem ADD` (`pk=SEQ`); gaps allowed. FIFO order comes from `seq`, never timestamps.
- **Reads**: `ConsistentRead` everywhere; a `Get` or a `Query` on one partition filtered in code. No GSI on any read-your-write path.
- **Passive Slack history (#122)**: Register a thread-local, send-ordered pointer in the same transaction as each input. Page that partition in reverse order and read current text and delivery state from the canonical input. Run the deployment backfill for inputs written by previous versions.
- **Atomicity** (ADR-009 rule): conditional `Put`/`Update`; `TransactWriteItems` (≤100 ops) for all-or-nothing; optimistic retry loops on marker items (`PENDING_TAIL` for `append`, `QUESTION_OPEN`, `BLOCK_ACTIVE`, `CONN_RUNNING` for one drainer per connector). A failed condition returns `{applied:false}`/false and writes nothing.
- **Conversation leasing (#181)**. Registration advances `SEQ/inputs` in the transaction that publishes the input. Leasing reads the counter before paging through `INPUTS`, then selects the oldest eligible registrations through that ID. At most three attempts target only those original IDs. A consistent read after refusal or response loss recognizes the caller's `leaseToken` UUID.
  - One [transaction](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html) conditionally puts one marker per input, up to 100. Each marker uses `pk=INPUTS` and `sk=L<padded input ID>`. Payload keys contain two `#` separators. Only the team, channel and event IDs vary in size on a claim, and together they already fit the [1,024-byte sort key](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Constraints.html#limits-partition-sort-keys). Even 100 markers stay well below 4 MiB regardless of message length.
  - A live pending input with no marker is eligible. Single, queue-head and conversation leases compete for the same marker. Its `state=claim` and three IDs let traces identify leases within the existing IAM projection. Counts and history use canonical inputs only.
  - Release and recovery replace the observed claim with `state=released`, using its token as `claimVersion` for the next conditional claim. Consumption, completion, rejection and removal close eligibility atomically with the input change. The small `closed` marker keeps only its keys and state so stale writers cannot reclaim a deleted registration. Re-registration gets a fresh ID. Existing inline leases remain consumable, releasable and recoverable without migration or backfill.
- **Errors**: items over 400 KB raise `StorageError`; throttling and `TransactionConflict` map to a transient `StorageError`.
- **Unavailable on DynamoDB**: `runCounts`, `budgetConsumption`, `lastBackupAt` read as `UNAVAILABLE` (cross-partition aggregates / no Litestream); `retryMeasurement` is omitted.
- **Dashboard reads** (#160): month costs come from the provider-month counters; threads, runs, checkpoints and failed operations from one `Query` per partition. `INPUTS`, `OPS` and `RUN_CHECKPOINTS` are read with a projection that leaves out every text. Skill run records live in `THREAD_RUNS` with a 24-hour TTL. A contract test fails on any `Scan` ([ADL](../../decision-log/2026-12-24-dashboard-running-work.md)).
- **Config items** (`ConfigStore`): workspace identity and channel bindings are JSON items validated by strict zod schemas; no secret is stored (secrets stay in env/Secrets Manager; amended by [ADR-018](./adr-018-console-managed-secrets.md): provider and Connector settings may hold a key reference and its last 4 characters). `seedFromConfig` is idempotent.
- **Selection**: `STORAGE=dynamodb` + `DYNAMODB_TABLE` (+ optional `DYNAMODB_ENDPOINT`) composes the DynamoDB adapter in `apps/service` and, since #157, in `agent budget`; unset or `sqlite` composes SQLite. A missing table fails fast naming the table.
- `describeStorageContract` passes unchanged on both adapters; CI runs it against DynamoDB Local. The table itself is provisioned by #133.

## Consequences

Per-partition `Query` filtered in code is O(collection) and acceptable at POC volume; revisit with a GSI only off the read-your-write paths. Aggregate admin reads report `unavailable` until a counter item is added. SQLite remains the default.

## Adoption Impact

architecture.md, tech-stack.md, `.env.example`, docs/runbook-deploy.md.
