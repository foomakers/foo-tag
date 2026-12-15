# Decision: `pair-explicit-approval` gate with the solo-maintainer token

## Date

2026-10-28

## Status

Superseded by the 2026-12-12 decision on autonomous merges.

## Category

Quality Gate Configuration

## Context

`risk:red` PRs park at merge (`pair-explicit-approval` missing). The repository has a single human maintainer, and GitHub rejects an approving review from the PR author, so the non-author review path is impossible.

## Decision

- `.github/workflows/pair-explicit-approval.yml` from the GitHub implementation guide, unmodified (trusted ref, head-pinned status, pending first).
- Repository variable `PAIR_SOLO_APPROVAL_TOKEN=true` (declared single-human). A red PR is approved by commenting `/approve <head-sha>` on it.
- `pr-state:*` labels provisioned.
- The maintainer's learnn-com membership is **public**. With a private membership the workflow's `GITHUB_TOKEN` does not see `author_association: MEMBER`, so stage 1 drops the token. Verified on PR #58.
- No branch protection (owner decision, 2026-11-01): single maintainer, the merge authority is the cycle merge stage + the `/approve` token.

## Alternatives Considered

- **Second human reviewer account**: gives independent review, but no second account is available.
- **Advisory red rule (context not required)**: weaker; a red PR could merge without explicit confirmation.

## Consequences

The token gives explicit human confirmation, not independent review. It is not forgery-resistant while the agent runs on the maintainer's credentials. A force-push voids it.

## Adoption Impact

- `adoption/tech/way-of-working.md`: Quality Gates note.
