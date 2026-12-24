# Decision: Org admin role, config seed and authority over channel admins

## Date

2026-12-24

## Status

Active

## Category

Security

## Context

[#156](https://github.com/foomakers/foo-tag/issues/156) adds roles to the console. Channel admin already exists as a grant of a chat user in one channel ([channel access](./2026-12-12-channel-access.md)); only a channel admin could change it. Settings above a channel need an owner, and there are no invitations: an account is listed after its first sign-in.

## Decision

- **Three roles.** Member: any signed-in company account, may tune the threads of the channels whose allowlist holds its chat user. Channel admin: the existing admin grant of the linked chat user; also changes that channel's defaults. Org admin: a grant on the Google account; everything, roles included.
- **Org admin over channel admins.** An org admin gives and removes channel admin in any configured channel. This revisits the channel access decision, where only an admin of that channel could. `manageGrant` (chat, CLI) is unchanged.
- **Seed.** `FOO_TAG_ORG_ADMINS` lists the emails of the first org admins. The first nonempty list is stored once, when the console API starts; later lists write nothing. An account signing in with a stored email becomes org admin and the email is used up, so a removed admin does not come back.
- **Parsed by the console, not by `loadConfig` nor the chat service.** Only the console reads org admins, and a console mistake never stops chat ([ADR-015](../tech/adr/adr-015-web-console-and-identity.md)). An invalid value refuses sign-in.
- **Checked at write time.** The write itself requires the actor to be org admin and one org admin to remain. The actor is the session's account.
- **No cached role.** One guard, `can`, reads the stores at every call: a change applies from the next request.
- **One chat user per client.** Channel roles need exactly one linked chat user on the channel's client. With none, or two workspaces of the same client, nothing is granted.

## Alternatives Considered

- **First sign-in becomes org admin.** Whoever arrives first takes the organization.
- **Channel roles on the Google account.** A second source for the grant that chat already checks.
- **Role inside the session.** A demoted admin would keep it until sign-out.
- **Seed applied at every start.** It would restore removed admins.

## Consequences

- An account already signed in when the seed is deployed must sign in again to become org admin.
- With no seed nobody is org admin: roles are refused to everyone, chat and CLI grants keep working.
- A stored list is not corrected by changing the variable: an org admin does it from the page or, if nobody listed can sign in, the operator deletes the stored item (runbook §7.4).
- An unlink suspends the channel roles in the console; the grant stays with the chat user.
- Removing the roles routes leaves every grant valid for chat and CLI.
- The console role gains access to the `ORG_ROLES` and `ALLOWLIST` partitions and may list accounts and links.

## Adoption Impact

`infrastructure.md`, `boundedcontext/collaboration.md`, deploy runbook and setup docs updated.
