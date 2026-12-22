# ADR-011 — Serverless transport: Lambda Function URL + SQS FIFO + worker Lambda

## Status

Accepted (decision taken in story #133; human approval at PR review, risk:red)

## Date

2026-12-22

## Context

Slack ingress today is Socket Mode on a long-lived host. #133 runs the same core on Lambda over DynamoDB ([ADR-010](./adr-010-dynamodb-storage-adapter.md)). Slack needs an ack in 3 s; a run takes minutes. Per-conversation order must hold. Slack retries.

## Options Considered

1. **One Lambda behind Function URL, run inline**: breaks the 3 s ack; Slack retries duplicate runs.
2. **Function URL + async self-invoke**: no ordering, no DLQ semantics, weak dedup.
3. **Function URL ingress → SQS FIFO → worker Lambda** (chosen): fast ack, ordering by group id, dedup by id, DLQ.
4. **API Gateway + Step Functions**: more infra and cost than the flow needs.

## Decision

- **Ingress Lambda** (Function URL, auth `NONE`, Slack signature verified in code, 5 min window): `app_mention` events are persisted raw then queued; thread replies in bound channels are queued unpersisted; `message_changed`/`message_deleted` and block-action interactions are queued. Bot/self/unbound events are acked and dropped. Bad signature → 401, send failure → 500 (Slack retries).
- **Dedup**: persist marks the event `changePending`; after the SQS send it is cleared. A retry after a failed send re-sends; a completed duplicate is acked with nothing queued. FIFO dedup id = Slack event id (`answer:<actionKey>` for interactions).
- **SQS FIFO**: group id = conversation key (`team:channel:thread`, [ADR-008](./adr-008-channel-ports.md)). DLQ (FIFO) after 3 receives. Visibility timeout 6 × worker timeout.
- **Worker Lambda** (batch size 1, 15 min): runs the core (`compose` with injected DynamoDB storage, no SQLite in the bundle) and replies via Slack Web API. A deadline guard yields the run at `remaining − 20 s`: checkpoint + continuation message ([ADR-013](./adr-013-managed-agents-runs-across-invocations.md)). Failures rethrow so SQS redelivers.
- **Secrets**: one SSM SecureString `/learnn-tag/serverless/env` (JSON of env vars), read at cold start. The template carries only `DYNAMODB_TABLE` and `ENV_PARAMETER`.
- **CDK**: `ServerlessStack` in `apps/infra`: table (PAY_PER_REQUEST, RETAIN), queues, two arm64 Node 22 esbuild functions, least-privilege IAM (no wildcards). Stack `LearnnTag-serverless`.
- **Skills** on Lambda: managed-agents only, no tunnel; catalogue via GitHub API ([ADR-013](./adr-013-managed-agents-runs-across-invocations.md)).
- **Dependencies**: `@aws-sdk/client-sqs`, `@aws-sdk/client-ssm` (`^3.700.0`, `apps/service` only), `esbuild` (`apps/infra`), `@types/aws-lambda`.

## Consequences

- Positive: no host to keep on; ordered per conversation; at-least-once with dedup; DLQ for poison messages.
- Function URL auth is `NONE`: the signature check is the only gate; it must stay first, before any write.
- Thread replies are queued from ingress without persisting; the worker checks `isActiveThread`, then persists.
- Redelivery after a mid-run crash is deduplicated, not replayed: the core consumed the input before the failure. Long runs and crash resume: [ADR-013](./adr-013-managed-agents-runs-across-invocations.md).
- `recoverLeased` runs on every cold start.
- docker-pi EC2 variant: #141.
- Exception to "only `storage-dynamodb` imports the AWS SDK": `apps/service/src/lambda` imports SQS and SSM clients.
- Real-AWS deploy not exercised; verified on the local emulator only.

## Adoption Impact

`architecture.md`, `tech-stack.md`, `infrastructure.md`, `docs/runbook-deploy.md` updated.
