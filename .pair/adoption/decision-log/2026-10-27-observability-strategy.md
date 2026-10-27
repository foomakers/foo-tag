# Decision: Observability strategy — passive in the POC

## Date

2026-10-27

## Status

Active

## Category

Tooling Preference

## Context

Bootstrap observability assessment. Guidelines' decision tree (no enterprise budget, no Kubernetes, simple metrics) points to open-source or none. The source spec asked for admin-channel alerts and an external heartbeat in the POC; the owner decided that active monitoring is not needed for the POC.

## Decision

Passive observability for the POC: structured JSON logs with `pino` (IDs, redaction, rotated local file) and essential metrics computed from the database and shown by `agent status`. No external platform, no tracing, no active alerting.

## Alternatives Considered

- **Admin-channel alerts and external heartbeat (Healthchecks.io)**: moved to v2 by the owner.
- **Prometheus/Grafana**: v2, as in the source spec.
- **DataDog / New Relic**: cost not justified.

## Consequences

During the pilot, health is checked manually and daily with `agent status`. The PRD was updated accordingly (P0 feature 11, User Story 3.1 AC3, post-launch monitoring, iteration plan).

## Adoption Impact

- `adoption/tech/infrastructure.md`: Observability section.
- `adoption/product/PRD.md`: alerting and heartbeat moved to v2.
