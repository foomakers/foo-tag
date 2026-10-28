# Decision: Slack delivery semantics — persist-before-ack enforced at the handler, dedup by idempotency key

## Date

2026-10-28

## Status

Active

## Category

Design

## Context

US-9 adds the Slack transport. The ACs require events persisted before ack, and a
Slack retry to collapse to exactly one input and one reply. Bolt Socket Mode
auto-acks the envelope before a listener runs, so the "persist before ack"
invariant cannot be hung on Bolt's envelope ack directly.

## Decision

- The invariant lives in a transport-agnostic handler (`receiveEvent`, `@learnn/slack`):
  it writes the raw event to the event log, then calls an injected `ack`, then
  forwards the event. The ordering is unit-tested with fakes and contract-tested
  against the real schema.
- Dedup is the `UNIQUE(team_id, channel_id, event_id)` key on both `raw_events`
  (collapses the downstream call) and `inputs` (collapses registration). A retry
  is therefore idempotent regardless of where the first delivery crashed.
- The real Bolt adapter passes a no-op ack (Bolt owns the socket envelope ack);
  at-least-once delivery plus the idempotency key is what guarantees one reply.

## Alternatives Considered

- **Custom Socket Mode receiver to control the envelope ack**: more faithful but
  disproportionate ceremony for the POC; dedup already makes retries safe.
- **Dedup only on `inputs`**: leaves a window where a duplicate triggers downstream
  work before registration; deduping at the raw event log closes it.

## Consequences

Delivery is at-least-once with exactly-once effects via the idempotency key. If
the process dies between persist and reply, Slack re-delivers and the dedup key
collapses it to the single already-recorded input.

## Adoption Impact

- None to adoption files; implementation in `packages/slack`, `packages/collaboration`.
