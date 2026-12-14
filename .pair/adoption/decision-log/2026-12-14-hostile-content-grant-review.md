# Decision: Grant-path security review (#42) — grants come from the declaration only; denials audited in `proxy_audit`

## Date

2026-12-14

## Status

Active

## Category

Security

## Context

#42 (SEC-06) proves repository and tool content cannot widen a run's grants. T-6 security review of the grant path.

## Findings

- Provenance: grants = `Skill.frontmatter` (`connectors`/`levels`, parsed by `validateSkills` from the leading frontmatter block only) → `SkillGrants` at dispatch → proxy `Grants`. No path reads manifest body, other clone files or tool payloads into grants. Proven by `hostile-repository-content.test.ts`.
- Proxy (`createPipeline.call`) is fail-closed: unknown connector or operation → `not-granted` before the key is read or upstream called. Proven by `hostile-tool-content.test.ts`, `hostile-grant-denial.test.ts`.
- Gap vs AC-3 wording: a proxy denial is recorded in `proxy_audit` (`rejected-grant`), not in the integrity `operations` table; nothing links them. `recordOperation` can store a denied (`failed`) row (`operations.test.ts`), but the proxy does not call it.
- `levels` are carried but the proxy enforces connector → operation only; a level is not checked at the proxy.

## Decision

No hardening code in #42 (story scope is proof). Follow-ups to refine if the owner wants AC-3 literally: (1) write an `operations` row on proxy `rejected-grant`; (2) enforce `levels` at the proxy. Until then `proxy_audit` is the denial record.
