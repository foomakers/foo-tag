# ADR-027 — Named sandbox patches

## Status

Accepted in [#166](https://github.com/foomakers/foo-tag/issues/166). Extends [ADR-025](./adr-025-sandbox-outlives-its-run.md) at sandbox teardown. Keeps the five operations of [ADR-004](./adr-004-sandbox-provider-abstraction.md).

## Date

2026-12-25

## Context

An idle sandbox can outlive a run. Once it stops, the next sandbox only has the thread history and a fresh checkout. A channel member needs to recover local commits and unstaged work without publishing code or trusting a checkout that an agent could rewrite.

## Options Considered

### Keep the workspace

A container or a remote session preserves more state. Its lifetime, credentials and storage depend on the provider. A second worker cannot reliably reopen it.

### Save one diff against the original commit

A binary Git patch travels between providers, fits the existing archive and can expire independently. It requires access to the original commit and excludes ignored files. We chose this option so an authorized member can recover the files in another thread without a push.

## Decision

- Capture when the service ends the sandbox. A run that leaves a sandbox idle produces no patch yet. Include changes relative to the recorded base, even after local commits. Exclude Git-ignored files and every `.env*` path, including tracked files. A clean tree has no patch or notice.
- For pi and Claude Code, copy the base objects before mounting the clone. After stopping Docker, use a private Git directory and index outside the mount. Disable external diff, filters, hooks and inherited configuration. Apply only in a fresh checkout of the saved commit before mounting it.
- For Managed Agents, request a fixed foreground command and check its exact tool call, successful result and turn completion. The command writes a nonempty patch to session outputs and returns its digest. Read the bounded, session-scoped file via the [Files API](https://platform.claude.com/docs/en/managed-agents/files). Verify its SHA-256. Restore with a `file` resource on a new, pinned session. Check HEAD and the file digest, then require a confirmed apply before work starts.
- Write a `save_patch` operation before the archive PUT. Use a random `patches/` key in the existing `ObjectStore`. Read it back and compare SHA-256 before conditionally inserting the record through `PatchRepository` ([ADR-009](./adr-009-storage-ports.md), [ADR-010](./adr-010-dynamodb-storage-adapter.md)). A name combines repository basename, UTC date and a random suffix. Team, channel and name identify its repository, base, object key, digest and expiry. Only report a verified save. On failure report “not saved” and retain the Docker workspace.
- `restore <name>` requires an allowlisted user ID in the original channel and current repository access. Refuse unknown or expired names, a conflicting repository and a live sandbox. The runner receives a reference and rechecks authorization. Verify the record and bytes at use. Confirm the name and short commit only after startup. Keep the stored patch on failure. `resume` never applies a patch.
- With an effective idle timeout of zero, the restore command ends its own sandbox. Persist the patch name and base with the active thread record; only successful completion carries the reference across workers to the next code request, which verifies and applies it once. This preserves the zero idle timeout. Docker skips a duplicate save when the resulting patch matches the verified bytes.
- Managed Agents reserves the name in a `capture_patch` operation before capture; recover the verified record on redelivery before attempting another capture. A distinct `patch_notice` operation claims delivery once. Confirmed-unsent notices can retry the same name; an unconfirmed delivery is recorded as uncertain and not replayed. The stopped thread retains a conditional capture claim until capture and notification settle. This prevents concurrent stop/close and failed delivery from discarding the reference.
- Default to 30 days and 5,000,000 bytes per patch. Enforce expiry on reads and expire only `patches/` objects through the bucket lifecycle. Keep metadata to distinguish expired names from unknown ones.

## Consequences

### Benefits

The same record works on both storage adapters. Members can retry a restore while the patch is valid. A failed or interrupted save cannot produce a success notice.

### Trade-offs and Limitations

- Docker needs temporary disk for a second copy of Git objects. A nested repository or submodule fails capture to avoid a partial save.
- Managed Agents needs an extra billable turn and provider file storage. Restore uploads request a [one-hour expiry](https://platform.claude.com/docs/en/api/files/upload). Session files have a separate provider lifetime. A missing or unverifiable output fails capture.
- Chat transport does not guarantee exactly-once delivery when a post may have succeeded but the response was lost. Preserve the saved name and operation for reconciliation; do not automatically resend an ambiguous notice.
- Changes to otherwise included files can still contain sensitive data. Treat the archive as source code. Keep credentials out of sandboxes. Recovery after a runner crash or provider-side session expiry is outside this path.

## Adoption Impact

- [Architecture](../architecture.md#sandbox-providers) and [infrastructure](../infrastructure.md#storage) define the provider boundary and prefix lifecycle.
- [Execution](../boundedcontext/execution.md), [integrity](../boundedcontext/integrity.md), [session](../boundedcontext/session.md) and [collaboration](../boundedcontext/collaboration.md) cover capture, verification, authorization and notices.
- [Repository Workspace](../../product/subdomain/repository-workspace.md), [commands](../ux-ui.md#commands) and the [deploy runbook](../../../../docs/runbook-deploy.md#named-sandbox-patches) describe restore, settings and recovery.
