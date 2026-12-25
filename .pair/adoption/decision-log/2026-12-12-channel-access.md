# Decision: Verify the operator before changing channel access

## Date

2026-12-12

## Status

Active. Revisited by [org admin and roles](./2026-12-24-org-admin-and-roles.md): an org admin changes the admin grants of any channel. Revisited by [links from the console](./2026-12-24-link-channels-from-console.md): the console session and chat link verify the operator there, and org admins change any allowlist.

## Category

Convention Adoption

## Context

[Story #21](https://github.com/foomakers/foo-tag/issues/21) adds the first channel access commands to the operator CLI. Slack supplies the author of a delivered message. A local command has no equivalent sender.

## Decision

Use Slack [`auth.test`](https://docs.slack.dev/reference/methods/auth.test/) with the operator's `SLACK_USER_TOKEN`. Require a human user in the bot's workspace. Pass the verified user ID to collaboration, which checks current admin rights in the target channel before each change.

The first nonempty seed initializes the channel. Explicit access and admin rights are separate grants. Removing admin rights leaves any explicit access in place. Revocations survive restarts.

## Alternatives Considered

- A caller-supplied actor ID would let an operator impersonate a channel admin.
- Reapplying config on each startup would silently restore revoked grants.

## Consequences

The CLI needs an operator token and Slack connectivity for mutations. Keep this token out of the service environment. Seed at least one admin and retain an admin when handing off access. `init`, `status` and `doctor` remain read-only.

## Adoption Impact

[Operator commands](../tech/ux-ui.md#commands) now cover per-channel access management. [Host secrets](../tech/infrastructure.md#secrets) describe the operator token.
