# Decision: Repository Workspace — git-backed local copy and a local-first grounding path, separate from the source-choice selection

## Date

2026-10-29

## Status

Active

## Category

Design

## Context

US-10 grounds code answers in a local copy of the bound repository: an up-to-date
copy is read directly, a missing/stale copy is cloned/refreshed at a recorded
commit before answering, a refresh failure yields an honest inability (no stale or
fabricated answer), and a missing path answers gracefully. US-11 already shipped
`selectAndRead` over the `LocalCopy` interface — but it routes a missing local
copy to the GitHub API (source choice), which is a different policy from US-10's
"missing ⇒ clone the local copy before answering", and its `GroundingResult`
shape is pinned by exact-equality tests.

## Decision

- Add `GitLocalCopy` (Execution) as the concrete `LocalCopy`: a shallow
  clone-when-absent / fetch+checkout-when-stale at a recorded commit (depth 1 to
  respect the job-start budget), reading files with `fs` only. Git runs as an
  explicit argv via an injected `GitRunner` (never a shell), so nothing in the
  repository is ever executed and untrusted content never reaches a shell (AC-3).
- Add `groundFromLocalCopy` + `composeLocalCopyReply` (Execution) as US-10's
  local-first path: clone/refresh then read, a caught refresh failure grounds
  nothing (AC-4), and requested paths are partitioned present/missing so a missing
  path is noted gracefully (AC-5). It does not modify US-11's `selectAndRead` —
  the two policies (local-first grounding vs. local-or-API source choice)
  coexist as distinct capabilities.
- Add `RepositoryCloneSource` + `GitHubAppCloneSource` (Connectors): a read-only
  seam that yields an authenticated clone URL only (token as `x-access-token`),
  never performing git itself and exposing no push/write surface. A missing token
  surfaces as a typed `unavailable`, feeding the refresh-failure path.

## Alternatives Considered

- **Extend `selectAndRead` to clone on missing and report missing paths**: would
  change `GroundingResult` and break US-11's exact-equality tests, and would fold
  two different source policies into one function. Rejected for a separate path.
- **Clone a specific SHA shallowly (`fetch --depth 1 <sha>`)**: not guaranteed
  over all transports without server-side allow flags; tracking the branch tip and
  checking out the resolved head is portable and still shallow.
