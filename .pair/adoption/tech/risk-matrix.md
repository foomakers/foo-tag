# Risk Matrix — Adoption Delta

Project delta over the quality model (`.pair/knowledge/guidelines/quality-assurance/quality-model.md` §6). Sections absent here fall back to KB defaults.

## Tag Projection

Active: risk, cost

## Criticality Table

| Service/Domain | Criticality |
| --- | --- |
| packages/execution | High |
| packages/integrity | High |
| packages/connectors | High |
| packages/collaboration | Medium |
| packages/session | Medium |
| packages/slack | Medium |
| packages/telegram | High |
| packages/shared | Medium |
| apps/service | Medium |
| apps/admin-cli | Low |
| apps/console | Medium |
| tools/eslint-config | Low |
| tools/prettier-config | Low |
| tools/ts-config | Low |

Rows are keyed by the deployable that owns the touched files. Values follow §6 "Choosing a value": High where credentials, isolation or external-write integrity are handled; Medium for user-facing or shared surfaces without credentials; Low for the internal operator CLI and the shared tooling configs. Unlisted deployables resolve to High (conservative); a change touching several takes the highest.

## Overrides

- tier.yellow.reviewers: 0 — single developer; the pair review is the reviewer and yellow auto-merges once gates are green
- tier.red.reviewers: 0 — Pair performs the extended review
- tier.red.explicit-approval: false — a passing Pair review and green checks authorize merge
