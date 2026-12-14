# Decision: Postpone live Slack check of #49 to pre-release

## Date

2026-12-14

## Status

Active

## Category

Process

## Context

Review finding r0-5 asks for a live Slack check of `propose_memory` on both the coordinator and the managed agent paths. Both paths are proven with fakes and the real composition in `main.ts`. A live workspace is not available during review.

## Decision

The maintainer postpones the live Slack check to pre-release. #49 merges on fake-backed evidence. The release owner runs one mention per path in a real workspace before release and records the outcome on #49.

## Consequences

AC 1 stays proven with fakes only until the pre-release check runs. A failure there blocks the release, not this PR.
