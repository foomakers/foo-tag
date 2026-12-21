# ADR-007 — AWS EC2 host provisioned with CDK

## Status

Accepted (decision taken in story #118; human approval at PR review, risk:red)

## Date

2026-12-21

## Context

[ADR-002](./adr-002-infrastructure-strategy.md) left the cloud provider and IaC as a follow-up to the POC. Story #118 requires one app that provisions a host for `docker-pi` and `managed-agents` (always-on, Socket Mode, no inbound ports, no NAT), testable on a local AWS emulator.

## Options Considered

Stay on the local macOS host without IaC. Or AWS EC2 with CDK (TypeScript, same stack as the repo).

## Decision

`apps/infra` (`@learnn/infra`): AWS CDK v2 (`aws-cdk-lib`, `aws-cdk`, `constructs`, versions in the pnpm catalog), one stack per provider, EC2 Graviton host, SSM Session Manager access, encrypted gp volume, IMDSv2. Secrets are operator-created SSM SecureStrings (`/learnn-tag/<provider>/env`, `/learnn-tag/<provider>/clone-token`) fetched at boot; never in template or user data. The host clones the repo and builds from source (as on macOS). Company-specific infrastructure stays in a separate repository. The macOS POC host remains valid.

## Consequences

Always-on EC2 cost per provider. AC3/AC4 (real bot run) need a real host. Emulator covers synth and deploy only.

## Adoption Impact

tech-stack.md (IaC dependencies), infrastructure.md (target host, IaC, secrets), runbook § 6.
