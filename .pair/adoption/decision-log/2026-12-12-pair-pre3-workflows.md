# Decision on the Pair workflow migration

## Date

2026-12-12

## Status

Active

## Category

Process Decision

## Context

Pair v0.6.0-pre.3 replaces delivery-cycle flags and JSON model profiles with named YAML workflows and configurations.

## Decision

Pin the verified GitHub release tarball and update the knowledge base from the same release. Use `refinement` for Draft cards, `delivery` for prepared cards, and `full` for both. Keep prerequisite, review, CI and head checks. Use native Codex with GPT-6.3 Astra for the Astra entry points. Run the existing economical model choices through native Claude and Codex because the prerelease does not discover the project skills through Pi in a clean checkout.

The maintainer requested `codex-insane` for the restarted runs. It sets GPT-6.3 Astra and Codex effort `max` for every agent step.

The prerelease resolves existing story worktrees under `../pair-worktrees/foo-tag/`. Move registered worktrees using Git so their commits and local edits remain available. In this release, nested delivery loops fail at runtime after expansion. Define the same ordered steps directly in `full.yaml`; start prepared stories through `delivery.yaml`.

After migration, run focused delivery batches rather than repeatedly scanning the full board. Expose the migrated skills to Codex through a run-local skills directory so older story branches can resolve them. Close superseded PR #75 so Pair resolves #93 as the active PR for #19. Link #47 to the already delivered #39 scaffolding.

Consolidate the resumed Astra delivery into one Pair batch with three parallel slots. Resume active cards from their saved checkpoints and retain the failed runs for #37 and #47 before retrying them.

On #26 the delegated CLI flag left the verified head parked. The session monitor now uses GitHub squash merge with the verified SHA for parked cards whose Pair review, gates and GitHub CI have passed. Confirm the linked issue closed and synchronize its board status.

Enable local workflow telemetry in the project’s Astra and economical profiles. New runs record step duration, token usage and outcome.

Pair requires a standalone `Closes #<card>` line to associate an open PR. Normalize existing closure references without changing the commit.

The maintainer delegated merge authorization for all risk tiers. Pair uses the extended review for red cards and verifies the reviewed head, quality gate, CI and base before authorization. Pair v0.6.0-pre.3 requires an approval record for its native merge step. The operator supplies that record using `pair-cli run <workflow> --card <card> --approve <card>` after verifying the parked head. Disable the separate GitHub human-approval workflow. Saved runs retain their original workflow.

## Alternatives Considered

- Retain the old scripts through a compatibility wrapper. Named workflows give operators the release's supported execution and resume commands.

## Consequences

The old watch script has no equivalent CLI flag in this release. Re-run a named workflow to resume it. Existing v0.5.2 handoffs are historical evidence. New named workflows keep their own run state.

## Adoption Impact

Use `pnpm pair-run:full:astra --filter "user story,bug"` for the Astra batch. Use `--root <epic>` to select the direct children of one epic. The workflow definitions and model configurations live under `adoption/tech/`.

## Stable v0.6.0 follow-up (2026-12-31)

The CLI and KB must both use stable v0.6.0. The obsolete pre.3 release tarball no longer installs. Discovery uses one `each: cards` include around refinement and task planning, so each produced Draft story has a single ordered child run. Pair v0.6.0 scopes the aliases of included workflows; a root `judge` or `build` alias does not configure that include. Do not declare unused aliases on discovery, since that would allow a valid-looking configuration to silently run the wrong model. For discovery use `discovery-claude`, `discovery-codex` (economical optional profiles), or the existing default `codex-insane`.

Custom discovery configurations should set the included step IDs explicitly. This keeps their precedence and effort visible in the native Pair dry run. For example:

```yaml
version: 1
name: discovery-custom
defaults: { engine: codex, model: gpt-6.1-terra, effort: medium }
steps:
  refine/refine: { model: gpt-6.2-sol, effort: high }
  refine/tasks: { model: gpt-6.1-terra, effort: medium }
```

The validator deliberately refuses the unscoped form `aliases.judge` or `aliases.build` for discovery instead of accepting it and ignoring it. Normal inline refinement, full and delivery workflows still support their `build` and `judge` aliases. Their economical profiles do not need discovery-only step overrides. `claude-full` and `codex-full` also use these two inline aliases; the old include-scoped configuration was invalid with the adopted inline `full` workflow. No default engine/model change or weakening of the project classification and review gates.

Use `pnpm pair-config:check` for the offline configuration regression and `pnpm exec pair-cli run discovery --engine codex --config discovery-codex --card <root> --dry-run` to inspect the exact resolved engines and settings without launching workers.
