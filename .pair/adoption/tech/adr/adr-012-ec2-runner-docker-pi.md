# ADR-012 — On-demand EC2 runner for docker-pi on the serverless stack

## Status

Accepted (decision taken in story #141; human approval at PR review, risk:red). Amended by [ADR-021](./adr-021-sandbox-start-from-environment.md): the thread's environment, not the channel, decides the handoff; conversations are handed over too; requests carry the environment snapshot. Amended by [ADR-024](./adr-024-sandbox-outlives-its-run.md): a container waits for its thread's next run, and the power-off waits for the last container.

## Date

2026-12-22

## Context

Skills never run in Lambda: docker-pi needs a Docker host, per-generation Unix sockets for the model proxy ([ADR-005](./adr-005-pi-model-transport.md)) and a credential proxy on the same host. The worker Lambda ([ADR-011](./adr-011-lambda-sqs-fifo-transport.md)) must return before the run ends. State is DynamoDB only, no GSI ([ADR-010](./adr-010-dynamodb-storage-adapter.md)).

## Options Considered

1. **RunInstances from a prebaked AMI per run**: fast boot, but needs an AMI pipeline (out of scope) and leaves terminated-instance churn.
2. **One stopped instance, `StartInstances` per run, self-stop when idle** (chosen): built once from source at first boot ([ADR-007](./adr-007-aws-cdk-host-provisioning.md)), image cached on EBS; idle cost is stopped EBS only.
3. **Always-on instance**: violates "none stays running".
4. **Lambda polls the runner**: keeps Lambda waiting, breaks the worker deadline.

## Decision

- **Handoff**: for docker-pi channels the worker enqueues a `RunRequest` on a standard SQS queue (+ DLQ, 3 receives), then calls `ec2:StartInstances`; an already-running instance is only queued. Start failure → "sandbox unavailable" reply, run marked failed.
- **Runner**: `apps/service/src/runner` (`compose()` on DynamoDB ports, Slack Web API, docker-pi provider, local model/credential proxies). Long-polls the queue, claims each request once (`runOnce`, conditional write; SQS may redeliver), one container per job, ≤ 4 concurrent, replies in the thread. Isolation self-test fails → no job starts, failed reply (fail-closed, [ADR-003](./adr-003-sandbox-isolation.md)).
- **Stop**: worker records a workspace/channel/thread stop in DynamoDB; the runner polls (≤ 15 s) and calls provider `stop`. FOO149-05 moves scoped stops to `RUNNER_STOPS_V2` because older runners poll the entire legacy partition and acknowledge only two-part keys. Drain the outgoing pair before a coordinated upgrade or rollback ([runbook](../../../../docs/runbook-deploy.md#changing-the-runner-stop-protocol)).
- **Idle**: no active run and empty queue for `idleStopMinutes` (default 5, CDK context) → OS power-off; `InstanceInitiatedShutdownBehavior=stop`. Crash → systemd `OnFailure` powers off; the request is redelivered at next start but its claim already exists, so it is deleted without re-running (at-most-once, ADR-004): a crashed run is not replayed. EC2 reports `running` until the guest halts, so the runner records a draining marker (DynamoDB `RUNNER_DRAIN`) before poweroff and clears it on boot; the worker repeats `StartInstances` while it is set and the previous state was `running` (no-op), until it really starts from `stopped`.
- **CDK** (`apps/infra/src/runner.ts`): Graviton instance, IMDSv2 required, encrypted EBS, no ingress rules, public subnet without NAT. Runner role: table actions, queue consume, `ssm:GetParameter` on the env parameter and the clone token, later also on the console-managed GitHub App, provider and Connector keys ([ADR-022](./adr-022-connectors-in-sandboxes.md)). Worker role: `ec2:StartInstances` on the runner ARN + `sqs:SendMessage` on the runner queue only. No wildcards, one exception: the AWS-managed `AmazonSSMManagedInstanceCore` on the runner role (Session Manager access, `Resource: *`).
- **Secrets**: env parameter and clone token are SSM SecureStrings read at runtime; never in template or user data.

## Consequences

- Positive: both providers supported; idle cost is stopped EBS; handoff is at-least-once with claim-once.
- Cold start (start instance + service boot) may miss the PRD 60 s job-start p95; to be measured (runbook §7.1), recorded as a risk.
- First boot builds from source (slow, needs network + clone token); no prebaked AMI.
- Runner is a single instance: concurrency cap 4, no scale-out.
- Real-AWS deploy not exercised; verified on the local emulator and CDK synth only.

## Adoption Impact

`architecture.md`, `infrastructure.md`, `docs/runbook-deploy.md` updated.
