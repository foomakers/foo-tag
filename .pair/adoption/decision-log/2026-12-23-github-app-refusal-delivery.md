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

- Owner decision 2026-12-23 (R179-13): when GitHub is unreachable, the reply asks the member to
  resend the request. Nothing is queued and no resume is promised; zero jobs start.
- Owner decision 2026-12-23: `close refusal: <declaration>` as a chat command by a channel admin is
  confirmed.

## Implementation status

The FIFO fix preserves the confirmed-unsent retry when a later queue operation fails. A
delivered refusal is confirmed in the store, so a claim without confirmation is uncertain. `agent
status` lists these cases on SQLite, and the service logs them at boot on SQLite and DynamoDB.

A channel admin closes them by writing `close refusal: <declaration>` in the refusal's thread:

- It closes every uncertain refusal of that thread. Closing stores the admin's user ID, the time and
  the declaration on the refused input. The declaration needs no external reference.
- A closed refusal is final: it cannot be claimed, released or resent. If a delivery was still in
  progress and then failed as unsent, it is not retried.
- It is a chat command, an exception to operators using the `agent` CLI: the channel verifies the
  admin's identity on Slack and Telegram, and the command works on SQLite and DynamoDB. The CLI
  verifies only Slack identities and reads SQLite.
- Authorization is the channel's admin grant, not `COMMAND_ALLOWLIST`.

See the [onboarding runbook](../../../docs/runbook-onboarding.md#interrupted-github-app-refusal-delivery).
