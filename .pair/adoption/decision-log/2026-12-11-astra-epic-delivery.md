# Decision on autonomous epic delivery with Astra

## Date

2026-12-11

## Status

Active

## Category

Process Decision

## Context

The maintainer delegated implementation decisions for the open epic cards. Two reviews exposed unconnected service paths. A third card requires evidence from live services.

## Decision

- #18 includes Slack thread input registration and active-run lookup. Use actual Slack message timestamps and test pending edits and deletions through the service wiring.
- #19 uses the configured sandbox conversation for mentions that enter the sandbox path. Test the initial reaction and updates to a single progress message through the production entry point.
- #55 stays in review until a live Managed Agents session through cloudflared verifies the required connector calls and absence of company tool credentials in the session.
- #25 and #26 depend on the merged sandbox-provider interface (#53). #26 also depends on the merged Docker provider (#24).
- Use Codex with GPT-6.2 Astra for delivery. Recover tooling failures with the existing checks and preserve their evidence.

After the batch stopped on durable preparation failures, restart #19 and #25 with focused Pair runs in their existing worktrees. Keep the prior run evidence. Re-enter independent review on the resulting commits. For #25, use a verification branch to run Gate B on Linux Docker at the exact PR commit. Gate B passed on `49f7a717` and the evidence is on PR #89. Rerun the suite when the reviewed head changes.

The aligned #19 branch passed CI at `9c6c362`. Its sealed evidence check reported out-of-scope changes, so it remains in review pending a contract that covers the authorized scope. Rebuild #19 test-first from `origin/main` in a separate worktree while keeping PR #75 and all its evidence available. #37 can advance independently with test-first repairs. #36 requires #26 because the model proxy must enforce the budget before forwarding requests.

On 2026-12-12, switch new delivery runs to Codex with GPT-6.3 Astra at the maintainer’s request. Start with independent review of the #19 rebuild and a test-first recovery of #25.

The #19 rebuild is PR #93, with PR #75 retained as the predecessor. For #25, the two additional defensive changes are published at `725daea`. Gate B passed again at that exact commit and the evidence is on PR #89.

## Alternatives Considered

- Resolve service integration findings with component-only tests. Those tests cannot establish the shipped Slack behavior.

## Consequences

The service integration fixes require test-first coverage on the real entry points. Live verification remains part of the acceptance criteria.

## Adoption Impact

[Automation policy](../tech/automation.md) records the delegation for this run.
