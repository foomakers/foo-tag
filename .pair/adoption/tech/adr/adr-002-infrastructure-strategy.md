# ADR: Infrastructure strategy — local POC, VPC target

## Status

Accepted

## Date

2026-10-27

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

## Consequences

### Benefits

- Gates A and B can start immediately with no cloud account.

### Trade-offs and Limitations

- The pilot week runs on a machine that must stay on; the VPC move (provider, storage, network) is a follow-up decision.
- Docker (or a compatible runtime) is a host prerequisite.

## Adoption Impact

- `adoption/tech/infrastructure.md`: environments, execution, storage, CI/CD, IaC, secrets.
