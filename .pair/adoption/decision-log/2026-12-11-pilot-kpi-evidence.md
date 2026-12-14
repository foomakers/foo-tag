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

## GitHub refinement evidence (#47, r0-2)

Use the update path from #29. An authorized channel member can target one existing issue with `run refine: #7` or `run pair-process-refine-story: #7`. The pinned repository must declare GitHub Projects or GitHub Issues under Project Management and the skill must declare GitHub write access. The sandbox proposes a complete `refinedBody` and a separate Slack `summary` in JSON. Only the service can choose the target and submit the update.

The host credential proxy requires a dedicated, repository-scoped GitHub App installation token in `GITHUB_ISSUES_WRITE_TOKEN`. Leaving it unset disables updates. The proxy checks for an open issue, skips unchanged bodies and verifies the returned issue number, URL and body. A started or unknown-outcome key in `operation_keys` blocks replay until an admin unblocks it on that identity. Only confirmed updates can contribute to the pilot measure.
