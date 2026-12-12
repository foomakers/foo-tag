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

Pin the verified GitHub release tarball and update the knowledge base from the same release. Use `refinement` for Draft cards, `delivery` for prepared cards, and `full` for both. Keep prerequisite, review, CI, head and maintainer approval checks. Use native Codex with GPT-6.3 Astra for the Astra entry points. Run the existing economical model choices through native Claude and Codex because the prerelease does not discover the project skills through Pi in a clean checkout.

## Alternatives Considered

- Retain the old scripts through a compatibility wrapper. Named workflows give operators the release's supported execution and resume commands.

## Consequences

The old watch script has no equivalent CLI flag in this release. Re-run a named workflow to resume it. Existing v0.5.2 handoffs are historical evidence. New named workflows keep their own run state.

## Adoption Impact

Use `pnpm pair-run:full:astra --filter "user story,bug"` for the Astra batch. Use `--root <epic>` to select the direct children of one epic. The workflow definitions and model configurations live under `adoption/tech/`.
