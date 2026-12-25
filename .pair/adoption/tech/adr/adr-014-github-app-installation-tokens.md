# ADR-014 — Repository-scoped GitHub App installation tokens

## Status

Accepted in story [#126](https://github.com/foomakers/foo-tag/issues/126), with live verification pending. Amended by [ADR-020](./adr-020-console-managed-github-app.md): an App saved in the console wins over the environment's.

## Date

2026-12-23

## Context

The service relies on separately provisioned GitHub tokens for reads, issue writes and Managed Agents mounts. Operators need automatic renewal and a clear remedy when a bound repository is inaccessible.

## Options Considered

- Keep static tokens and rotate them externally. This preserves current setup and leaves repository scope and rotation to each operator.
- Configure one GitHub App and mint installation tokens per repository and purpose. This centralizes rotation and requires an owner to install the App on selected repositories.

## Decision

- Enable App mode with both `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` in the service environment. Unset both to restore legacy token mode. A partial App configuration fails validation.
- Use Octokit to mint three distinct grants. Host reads use Contents read and Issues read. Issue writes use Issues write. Managed Agents mounts use Contents read, with only GitHub's implicit Metadata read. Each grant covers one repository.
- Reuse grants in service memory while more than five minutes remain. Recheck installation access before starting new work for an addressed chat message. If access is missing, give the member the cause and installation link in the thread.
- The private key and the read and write grants stay on the service side. Docker workspaces receive a checkout with a credential-free remote. Managed Agents receives only its mount grant. The existing runner bootstrap token still clones the service repository before startup.

## Consequences

Operators install the App with Contents read and Issues read/write on selected repositories and provision its private key through the service secret configuration. Each grant check has a two-second deadline. GitHub API or credential failures prevent App-authenticated work. `agent doctor` checks configured repositories independently and reports Contents read and Issues read/write access or the remedy.

## Adoption Impact

- [Connector scope and ownership](../boundedcontext/connectors.md)
- [Service secrets](../infrastructure.md#secrets)
- [App setup, owner verification and rollback](../../../../docs/runbook-onboarding.md)
