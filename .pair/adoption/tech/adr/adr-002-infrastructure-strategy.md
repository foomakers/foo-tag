# ADR: Infrastructure strategy — local POC, VPC target

## Status

Accepted (revised 2026-10-28 — release/deploy/CD strategy, see § Release, deploy and continuous delivery)

## Date

2026-10-27 (revised 2026-10-28)

## Context

- Type A POC, one developer, 6 weeks; one host running one service (ADR-001).
- The owner runs the POC on a local machine (macOS); the target after the POC is a cloud VPC (provider not chosen).
- The PRD requires backups to S3-compatible storage, restore on an empty host, and no secrets in the sandbox.

## Options Considered

### Option 1: Local machine with Docker, no IaC, manual deploy

- **Description**: Service as a Node process on the local machine; one container per job (ADR-003); MinIO as local S3-compatible storage; GitHub Actions for the quality gate; manual deploy; runbook instead of IaC.
- **Pros**: Zero hosting cost and setup; same container model moves to the VPC unchanged.
- **Cons**: Not reachable when the machine is off; no high availability; pilot depends on one laptop.

### Option 2: Cloud VPC from day one

- **Description**: Provision the target environment now.
- **Pros**: Production-like pilot.
- **Cons**: Provider choice and provisioning work not justified before gates A and B.

## Decision

Option 1 for the POC. Environments: production-equivalent on the local machine only, no staging. CI: GitHub Actions running `pnpm quality-gate` (pipeline provisioned by `/pair-capability-setup-gates`). Deploy: manual. IaC: none; a runbook covers host preparation and restore. Secrets: local environment file, git-ignored, never mounted in a container. Storage: MinIO container locally, replaced by the provider's object storage on the VPC.

## Release, deploy and continuous delivery (revision 2026-10-28, #51)

The release/deploy/CD approach, previously only "Deploy: manual", is settled for the POC along five dimensions. It is executable: the concrete commands below are implemented in `tools/delivery` (`pnpm release`, `pnpm deploy`, `pnpm deploy:rollback`) and documented in [docs/runbook-deploy.md](../../../../docs/runbook-deploy.md).

- **Target**: the local macOS host only, no staging. What runs on it depends on `sandbox.provider` (ADR-004): `managed-agents` (service + credential proxy with its tunnel, #55) or `docker-pi` (service + proxies + one container per job, Docker required).
- **Artifact**: a host build of the source checkout (`turbo run build`); the service runs as a Node process, not a container image (ADR-003). No service image on GHCR in the POC. **No secret is baked into the artifact** — the env file stays git-ignored and host-local (§ Secrets).
- **Versioning**: annotated git tags (`vX.Y.Z`) with generated release notes; no changesets or release tooling while deploy is manual from `main` (per [decision-log/2026-10-27-tech-stack-initial](../../decision-log/2026-10-27-tech-stack-initial.md)).
- **Trigger**: manual `pnpm deploy` from `main` for the POC; a self-hosted-runner CD pipeline is deferred to the VPC move.
- **Rollback**: `pnpm deploy:rollback` redeploys the previous tag with the same fail-closed guards, restoring the previous running version.
- **Fail-closed**: deploy refuses a dirty tree, a non-tagged commit, or a missing provider prerequisite (env file; Docker for `docker-pi`; the credential-proxy tunnel for `managed-agents`), leaving the previous version running.

Cross-links: [infrastructure.md § CI/CD](../infrastructure.md), [tech-stack.md § Release](../tech-stack.md), [decision-log/2026-10-27-tech-stack-initial](../../decision-log/2026-10-27-tech-stack-initial.md).

## Consequences

### Benefits

- Gates A and B can start immediately with no cloud account.

### Trade-offs and Limitations

- The pilot week runs on a machine that must stay on; the VPC move (provider, storage, network) is a follow-up decision.
- Docker (or a compatible runtime) is a host prerequisite.

## Adoption Impact

- `adoption/tech/infrastructure.md`: environments, execution, storage, CI/CD, IaC, secrets.
