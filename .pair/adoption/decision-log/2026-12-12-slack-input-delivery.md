# Slack input delivery and change retries

## Date

2026-12-12

## Status

Active

## Category

Convention Adoption

## Context

For [#18](https://github.com/learnn-com/learnn-tag/issues/18), the service needs the original Slack message identity both while a reply waits and after a run receives it. An edit can also arrive during sandbox startup or after a newer revision.

## Decision

Session tracks active work per workspace, channel and thread in the service process. The queue references the registered input by ID. Collaboration keeps the message timestamp, author, latest revision and prior text there. A lease reserves the row. Delivery sets `consumed_at` and freezes the input. Deleting a delivered message marks it revoked for audit.

For edits and deletions, extend the [Slack delivery convention](2026-10-28-slack-delivery-semantics.md). Persist the original event before the handler acknowledges it. Set `raw_events.change_pending` on receipt and clear it after successful processing. Redelivery can finish an interrupted change. Stores sharing the service’s SQLite connection suppress simultaneous attempts.

## Alternatives Considered

- Copying text into the queue creates two values that edits must keep synchronized.
- Treating receipt as completion suppresses retries when the handler fails.

## Consequences

SQLite upgrades existing tables on open and keeps previous receipts deduplicated. The service can still identify a consumed reply after dequeue. Bolt owns the Socket Mode acknowledgement. A successful Slack post and its local completion record cannot commit atomically.

## Adoption Impact

Updated the [Collaboration](../tech/boundedcontext/collaboration.md) and [Slack](../tech/boundedcontext/slack.md) delivery conventions.
