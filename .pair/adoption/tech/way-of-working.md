# 🤝 Way of Working

## Purpose

This document defines the **validated development practices and team workflows** for the project. It serves as the authoritative specification for all development methodologies, code review processes, and collaboration patterns that have been proposed by AI and validated by the development team throughout all phases outlined in the [way-of-working.md](../../knowledge/way-of-working.md).

**Who modifies this:** Development team with AI assistance during process optimization and workflow refinement
**When:** During all phases - Strategic Preparation, Sprint Execution, and continuous process improvement
**Authority:** All development activities must follow these validated practices

## Methodology

- **Kanban** is adopted: continuous flow, no iterations and no ceremonies (no standup, planning, review or retrospective).
- **Board columns** use the canonical macrostates: Draft → Ready → In Progress → Review → Done.
- **WIP limit**: 2 stories In Progress at a time (parallel work with coding agents).
- **Timebox**: the PRD's weekly gates (A–D) are the only checkpoints; when a requirement overruns, it is reduced or moved to v2 within one day, following the PRD's sacrifice order.

## Project Management

- GitHub Projects is adopted for project management. Project: **FooTag** (`foomakers`, project number 6, https://github.com/orgs/foomakers/projects/6), linked to repository `foomakers/foo-tag`. Access: `gh` CLI (no MCP); the token needs the `project` scope. See `.pair/knowledge/guidelines/collaboration/project-management-tool/github-implementation.md` for usage.
- Workflow: Kanban (see Methodology).
- Board: a single `Status` field with the canonical macrostates `Draft`, `Ready`, `In Progress`, `Review`, `Done`.
- Item types are labels: `initiative`, `epic`, `user story`, `bug`, `tech-debt`. Priority is a label: `P0`, `P1`, `P2`.
- **Tasks are not issues**: they live inside the user story as a checklist (`/pair-process-plan-tasks` default).
- **Issue references**: commits and PR titles use `[#<issue>]` so GitHub links them (template overrides in `.pair/adoption/tech/templates/`, [decision](../decision-log/2026-10-28-commit-issue-reference.md)).
- GitHub is also the code host (no `code-host` override); `base-branch`: `main`.
- Manual follow-up: enable the board workflows "Pull request merged → Done" and "Pull request opened → Review" in the project settings (not exposed by the CLI).

## State Mapping

| Board State | Macrostate |
| --- | --- |
| Draft | Draft |
| Ready | Ready |
| In Progress | In Progress |
| Review | Review |
| Done | Done |

## Quality Gates

- **Classification override**: `pair-process-refine-story` and `pair-process-review` retain classification, including when run by the adopted workflows; review reassesses the reviewed diff inside the review skill. This project override takes precedence over the shipped workflow grammar’s external-classification default.
- **Explicit approval**: disabled for every tier. The delivery workflow requires a passing Pair review, quality checks and CI on the PR head. Branch protection is disabled (owner decision 2026-11-01).
- `pnpm quality-gate` is the adopted project-level quality gate command (`turbo run ts:check test lint && pnpm format:check`). Standard pipeline only, no custom gates (decided at bootstrap); secret scanning is added by `/pair-capability-setup-gates`.
- Quality gate includes: type checking (`ts:check`), testing (`test`), linting (`lint`), formatting **checked, never written** (`format:check`). The reason is worth keeping when you adapt this file, **and so is its condition**: where the gate runs at **pre-push** — as it does with the hook layout below — the commits already exist, so a write-mode formatter rewrites the working tree without touching what is being pushed and only pollutes the next diff. If instead you fix staged files at **pre-commit** (lint-staged and friends), the write lands in the commit being created and that objection does not apply; adjust this line to what your hooks actually do. Either way **no step reachable from the gate writes files**, and formatting is applied deliberately as a commit (`pnpm format`, or your project's equivalent). `format:check` and `format` are **your** scripts to provide — no install step creates them, and a missing one fails as a missing script, not as a formatting violation. Record the decision in your own decision log.
- **Hook manager**: `husky` (KB default, decision D21/Q11) — pre-commit runs fast local checks, pre-push runs lint. Override here if the project uses a different hook manager (e.g. `lefthook`, `simple-git-hooks`); `/pair-capability-setup-gates` reads this override before provisioning.
- **Pre-merge tiering**: `disabled` (default) — every PR runs the full pre-merge check suite. Set to `enabled` to opt into risk-tier-scoped pre-merge checks (lighter checks on lower-risk PRs) per [tier-aware-pipeline.md](../../knowledge/guidelines/infrastructure/cicd-strategy/tier-aware-pipeline.md); `/pair-capability-setup-gates` reads this flag before generating the pipeline.
- **Review enforcement**: `disabled` (default — confirmed at bootstrap: single maintainer) — the pair review **runs and publishes its verdict**, but nothing it says blocks a merge: `pair-review` and `pair-explicit-approval` are not required status checks, and the 🔴 explicit-approval rule is advisory. Set to `enabled` to make them required and the rule binding, per [pr-states.md](../../knowledge/guidelines/collaboration/project-management-tool/pr-states.md); `/pair-capability-setup-gates` reads this flag before touching branch protection, and `/pair-process-bootstrap` asks for it when no decision exists. Disabled is the default deliberately: a review that blocks by default turns a first install into a repository nobody can merge into — on a single-maintainer repo the 🔴 non-author approval is unobtainable outright. The tier requirements themselves (reviewer count, SLA, checklist depth, whether 🔴 needs explicit approval) are redefinable in this file; that the review **runs** is not.
- **Review identity**: `none` (default) — every code-host write (the native review verdict, the `pair-review` publication) executes with the **session token**, i.e. the human or agent running the flow. Set to `app` (a GitHub App — recommended: it unlocks the Checks API and makes "who reviewed" auditable per-identity) or `bot-user` (a second machine account) to have those writes execute as a **dedicated review identity**, per [github-implementation.md](../../knowledge/guidelines/collaboration/project-management-tool/github-implementation.md) § Dedicated review identity (the model and the actor table are in [pr-states.md](../../knowledge/guidelines/collaboration/project-management-tool/pr-states.md)). Configured-but-broken is a **HALT**, never a silent fallback to the session user. It does **not** relax the 🔴 rule — and the exclusion is mechanical in two forms: an `app` identity is rejected by `pair-explicit-approval`'s account-type clause (`user.type == "User"`), while a `bot-user` identity **does** type as `"User"` and is rejected only by its login, so that form additionally **requires** the repository variable `REVIEW_IDENTITY_LOGIN` — unset, the identity is not healthy and the flow HALTs. Either way a `risk:red` PR still needs a second human account. A native `APPROVE` is submitted **only** where the adoption-gated light row authorizes it; every other approving verdict stays a comment-form review, so the identity never satisfies a host `required_approving_review_count` on the project's behalf.
- **Coverage guardrail**: `disabled` (default) — no coverage regression job. Set to `enabled` to opt into a job that blocks a PR whose coverage drops below a human-committed baseline (maintaining/improving passes — not an absolute wall); this also creates `tech/coverage-baseline.md`. See [coverage guardrail](../../knowledge/guidelines/infrastructure/cicd-strategy/tier-aware-pipeline.md#coverage-guardrail-opt-in-regression-gate-consumed-by-this-pipeline) + [config format](../../knowledge/assets/coverage-config-example.md); `/pair-capability-setup-gates` reads this flag before generating the pipeline.
- **Pair review required checks**: `pair-review` + `pair-explicit-approval` are the required status checks that make the review unskippable (R5.7) and enforce the 🔴 explicit-human-approval rule (D10). Not a flag: they are wired by `/pair-capability-setup-gates` in both pipeline modes. Status: [applied | not yet applied] — writing branch protection needs admin scope, so it is a deliberate human step; until applied, enforcement is advisory (the documented degraded mode). Ordering matters: provision the `pr-state:*` labels and the `pair-explicit-approval` workflow, confirm both contexts report on a real PR **and that the approval context re-reports on the same head SHA after a review submission**, and only then apply the protection — otherwise a never-reporting (or base-branch-reporting) required context blocks every merge, before or after the human approves. The steps live in [github-implementation.md](../../knowledge/guidelines/collaboration/project-management-tool/github-implementation.md) § Ordering (the model is in [pr-states.md](../../knowledge/guidelines/collaboration/project-management-tool/pr-states.md)); a host without a required-check API degrades to advisory enforcement and the gap is recorded here.
- **Shared config packages**: see [shared-config-packages.md](../../knowledge/guidelines/code-design/quality-standards/shared-config-packages.md) for the lint/format/type-config pattern and per-type override structure.

### Review Tier Matrix — overridable here

The per-tier requirements (reviewer count, SLA, checklist depth, whether 🔴 needs explicit approval) are **KB defaults**, resolved through the `Argument > Adoption > KB default` cascade. The defaults live in `quality-model.md` § *Per-Tier Requirements`; this file is where a project changes them.

**Overrides in force** (`tech/risk-matrix.md`). Pair reviews every tier. Effective matrix:

| Tier | Merge | Reviewers | SLA | Checklist | Approval |
| --- | --- | --- | --- | --- | --- |
| 🟢 Green | Auto-merge once gates are green | 0 (pair review) | — | standard | none |
| 🟡 Yellow | Auto-merge once gates are green and the pair review approves | **0** (pair review) | — | standard | pair review verdict |
| 🔴 Red | Auto-merge once gates are green and Pair approves | 0 (Pair review) | — | extended | Pair review verdict |

The "Merge" column only bites when `Review enforcement` is `enabled` (above). Disabled — the default — the review runs and reports, and none of these requirements block a merge.

### Custom Gate Registry

Named workflows resolve their gate targets through this registry.

| Order | Key | Gate | Command | Scope Key | Target | Required | Description |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | formatting | Formatting | `pnpm format:check` | formatting | increment | Yes | Check formatting during an increment. |
| 2 | quality-gate | PR quality gate | `pnpm quality-gate` | quality | pr | Yes | Run type checks, tests, lint, and formatting before delivery. |

## Merge Strategy

- **Method**: `squash` — all feature branch commits are squashed into a single commit on merge.
- **Commit format**: follows the [commit template](../../knowledge/guidelines/collaboration/templates/commit-template.md).
- **Branch cleanup**: feature branches are deleted after merge.
- **Merge confirmation**: `silent` — merge proceeds after the required checks pass.

## Git Workflow

Optional. Where the **code** lives and where a branch starts — the counterpart to the PM-tool declaration above, and the section every PR/branch operation reads. (Its sibling `## Merge Strategy` above owns how a PR *ends*: merge method, commit format, cleanup. The two are deliberately separate sections; `/pair-capability-publish-pr` reads both.) **Omitted by default**: pair assumes the code host is the same tool as the PM tool, so a single-tool project configures nothing here (convention over configuration, D21).

**Required when the PM tool hosts no code.** `linear`, `jira` and `filesystem` track items but own no repositories, branches or pull requests, so there is nothing for an omitted `code-host` to fall back to — declare it, or every PR operation HALTs with a setup pointer. `github-projects`, `azure-devops` and other repository-hosting trackers need nothing. **Existing project on one of those trackers?** Declare `code-host` once (or re-run `/pair-capability-setup-pm`, which backfills it) — a one-time upgrade step, after which nothing else changes.

| Field         | Default         | Meaning                                                                                                    |
| ------------- | --------------- | ---------------------------------------------------------------------------------------------------------- |
| `code-host`   | *(the PM tool)* | The tool hosting repositories, branches and pull requests. Declare it **only** when it differs from the PM tool — which includes every case where the PM tool hosts no code at all (`linear`, `jira`, `filesystem`). |
| `base-branch` | `main`          | The branch pull requests target and feature branches are cut from.                                          |

- **`code-host` omitted ⇒ code host = PM tool.** Behavior is identical to a single-tool project — nothing to configure, nothing to migrate.
- **The same tool named in both places is treated exactly as omitted** — single-tool, no dual-write. Sameness is per **product**, not per spelling: `github` ≡ `github-projects`, `azure-devops` ≡ `azure-repos` (canonical alias list in the resolution convention below), so the schema's two vocabularies never accidentally read as a split.
- Skills never assume the two coincide: issue/state operations route to the PM tool, PR/review operations route to `code-host`. The routing rule lives in one place — see [way-of-working / PM-tool + code-host resolution](../../knowledge/guidelines/technical-standards/ai-development/skill-conventions/way-of-working-pm-resolution.md), including the `Refs: <issue-id>` cross-linking convention that keeps the two tools linked without any native integration.

Example — split configuration (Linear for the backlog, GitHub for the code):

```text
- Linear is adopted for project management. Team: `ENG`. Access: Linear MCP Server.
  See `.pair/knowledge/guidelines/collaboration/project-management-tool/linear-implementation.md` for usage.
- `code-host`: `github` — repository `acme/platform`, access via `gh` CLI / GitHub MCP.
- `base-branch`: `main`.
```

## Assignment

- **No `default-assignee`** by choice: items and PRs are filed unassigned and a card is assigned only when it moves to `In Progress` (assignee = who is working on it). Skills warn when filing unassigned; that warning is expected.

## Assignment (reference)

Optional. **Who** items and pull requests are assigned to. **Omitted by default** — but omitting it has a cost worth knowing before you do: most boards are read **filtered by assignee**, so an item nobody is assigned is **invisible in an assignee-filtered view** even while it is open, green and carrying a PR. Skills never guess a default from the authenticated user (an agent running under a bot token would assign everything to the bot), so with nothing declared here they file items and PRs unassigned and warn.

| Field                | Default                | Meaning                                                                                                    |
| -------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| `default-assignee`   | *(none)*               | The identifier an item or PR is assigned to when the caller passes none.                                     |
| `code-host-assignee` | *(`default-assignee`)* | Only when the code host knows the same person by a different identifier than the PM tool (split configuration). Read for **pull request** assignment; items keep using `default-assignee`. |

Example:

```text
- `default-assignee`: `jane-doe`
```

The resolution order (`$assignee` argument → the adoption default for the side being written, `code-host-assignee` then `default-assignee` on a pull request → none + warning), the split-tool routing, and why the fallback is never the authenticated user live in [way-of-working / PM-tool + code-host resolution](../../knowledge/guidelines/technical-standards/ai-development/skill-conventions/way-of-working-pm-resolution.md#assignee-resolution).
