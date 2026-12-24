# GitHub App refusal delivery

## Date

2026-12-23

## Status

Accepted by the owner in [#126, AC8 and T-4](https://github.com/foomakers/foo-tag/issues/126).

## Context

A GitHub App access refusal gives the requester the cause and installation link. If the service
stops after persisting the attempt claim, both a crash before posting and a lost response after
posting leave the same durable state.

## Decision

- Retry automatically only when non-delivery is confirmed.
- Keep an uncertain attempt visible to an operator for explicit, audited resolution. An empty
  lookup and an expired or abandoned claim leave the outcome uncertain.
- The refused request starts zero jobs.
- Owner decision 2026-12-23: an operator's declaration is sufficient evidence to close an uncertain
  refusal. Closing is audited (who, when, declaration) and never resends the message.

## Implementation status

The FIFO fix preserves the confirmed-unsent retry when a later queue operation fails. A
delivered refusal is confirmed in the store, so a claim without confirmation is uncertain. `agent
status` lists these cases on SQLite, and the service logs them at boot on SQLite and DynamoDB.

Resolution remains to be implemented under T-4, per the owner decision above. The adopted SQLite CLI `agent op <id> link <ref>`
requires a verifiable external reference. The Telegram bot transport has no read-only verifier
for this refusal, and the CLI's authorization and data access are Slack and SQLite based. Closing
needs no external reference.

See the [onboarding runbook](../../../docs/runbook-onboarding.md#interrupted-github-app-refusal-delivery).
