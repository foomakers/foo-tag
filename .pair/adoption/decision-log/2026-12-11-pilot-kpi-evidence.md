# Pilot KPI evidence

## Date

2026-12-11

## Status

Active

## Category

Measurement convention

## Context

The gate D pilot targets depend on completed work and feedback visible to users. Slack retries, repeated skills and additional messages in a closed thread can otherwise change the totals.

## Decision

Count a job at provider completion and a repository skill at successful job start. Identify skills by repository and name. Each accepted mention enters the denominator once. A posted direct answer, successful backlog read, skill listing or status response enters the numerator. Mixed requests, deferred work, errors and clarification prompts contribute only to the denominator.

Count a refinement thread once when a verified final result includes a confirmed refinement issue update and at least two identified participants have contributed by publication. Include registered inputs and authorized queued contributions from the same workspace and thread.

Measure reaction time from the Slack mention timestamp to successful reaction acknowledgement. Measure sandbox readiness and first visible progress from the job start request. Keep the first sample per correlation and kind.

## Alternatives Considered

Historical message text and untyped issue links cannot distinguish an update from a proposed change or a created issue. The pilot uses structured completion evidence.

## Consequences

Historical events without sufficient evidence contribute no samples. The Slack bot needs `reactions:write` for acknowledgement samples. Failed acknowledgements leave the mention eligible for a reply.

## Adoption Impact

[Operations Admin](../product/subdomain/operations-admin.md) exposes the pilot measures through the existing read-only status command.
