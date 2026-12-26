# Decision: `run <skill>` — clone-scoped loader/validator in Execution, a deterministic command in Collaboration, and a model-free executor seam in Session

## Date

2026-11-01

## Status

Active. Superseded in part (2026-12-24): "skills **only** from the clone" no longer holds, enabled plugins are a second source ([ADR-023](../tech/adr/adr-023-plugins-second-skill-source.md)). Repository skills are still read only from the clone.

## Category

Design

## Context

US-27 lets a user run one of the cloned repository's own skills from the thread
with `run <skill>: <input>`, deterministically (no model triage), loading skills
**only** from the clone and excluding invalid ones. The run's live wiring to the
managed-agents provider and the per-channel clone workspace is owned by #53/#54,
and grant enforcement by #55; this story delivers the composable, fully-faked
units and their integration proof.

## Decision

- **Execution** owns a clone-scoped skill loader + validator: `loadCloneSkills`
  reads only the clone's skill roots (`.agents/skills`, `.claude/skills`) through
  a `CloneSkillReader` seam that is bound to the clone by construction — global/
  home/other-repo skills are structurally undiscoverable, not merely switched off
  (AC-4). `validateSkills` is fail-closed: a skill with missing/malformed
  frontmatter is excluded with a named, structured error and can never run
  (AC-2); a name collision across skill dirs excludes every colliding skill with
  one ambiguity error.
- **Collaboration** owns the deterministic grammar: `parseSkillCommand`
  (`run <skill>: <input>`, `skills`) and `resolveRun` resolve a name against the
  validated set by code, never the model (AC-1); an empty input after the colon
  runs with no initial input; an unknown/invalid name is unavailable and nothing
  runs (AC-3). `resolveRun` is generic over `{ name }` so Collaboration keeps no
  dependency on Execution.
- **Session** owns dispatch through a narrow `SkillExecutor` seam — deliberately
  with no model/triage surface, so a `run` command cannot reach the classifier.
  `handleSkillCommand` routes list/run/unavailable and reports in the thread;
  `SandboxSkillExecutor` adapts the five-operation `SandboxProvider` (ADR-004).
  The skill's declared connectors/levels are carried through as `grants` to bound
  the run (enforced by #55), never widened here — untrusted clone content never
  widens grants. Session gains a dependency on Execution (no cycle: Execution
  depends on neither Session nor Collaboration).

## Consequences

- The behavior is proven end-to-end with fakes (loader → validator → parser →
  dispatch, triage spy never called). Live verification on the managed-agents
  provider and the pipeline wiring (a per-channel clone skill set + provider in
  the composition root) remain for the provider-wiring stories (#53/#54) and are
  listed as external/pending — not claimed done here.
