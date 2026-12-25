# Decision: Link channels and change their access from the console, and gate chat on the stored bindings

## Date

2026-12-24

## Status

Active. Revisits [channel access](./2026-12-12-channel-access.md) and [chat-only channels](./2026-12-23-chat-only-channels.md).

## Category

Security

## Context

[#176](https://github.com/foomakers/foo-tag/issues/176) lets an org admin link a channel and lets its admins manage who may use the bot there. Until now a channel existed only in `FOO_TAG_CHANNELS`, read at start, and the CLI verified the operator with Slack `auth.test`.

## Decision

- **Operator verified by the console.** The actor is the account of the session. As channel admin it acts through its linked chat user ([account link](./2026-12-24-account-link-confirmation.md)), not `auth.test`. The CLI keeps `auth.test`.
- **Org admins link; org admins and the channel's admins change its allowlist.** The allowlist write checks the role in the same transaction. For a link the role is read again after the lookup, right before the write.
- **A link is a named binding** with no repository and nobody allowed. One conditional write: a channel already linked is refused.
- **Looked up before saving.** The console asks the client, with the service's bot token, for the channel's name and the bot's membership: Slack `conversations.info`, Telegram `getChat` and `getChatMember`. This widens the [ADR-015](../tech/adr/adr-015-web-console-and-identity.md) exception for client probes: still read-only, org admins only, token never returned or logged.
- **The stored bindings are the channel gate.** Ingress and pipeline read them through one 60-second cache. An unreadable store with no fresh cache knows no channel. Repository and tracker still come from the environment (#161).
- **The seed upserts the declared channels only.** It never removes a link and keeps the stored name. The ingress writes a declared channel missing from the store, only after verifying a signed request: on a first deploy no worker has run yet.

## Alternatives Considered

- **A picker of the bot's channels.** The Telegram Bot API cannot list them.
- **Trust the typed id.** A typo would link a channel nobody can see.
- **A store read per message.** Cost and latency on every event, for a gain of at most 60 seconds.
- **Environment and store together as the gate.** Two sources to reconcile.

## Consequences

- Removing an entry from `FOO_TAG_CHANNELS` no longer disables its channel: it stays linked, without repository. To silence it, remove its allowed users and admins. There is no unlink.
- **Before the first deploy of this version**, check the stored bindings of channels removed from the environment earlier: they become active again for whoever still has a grant ([runbook §7.8](../../../docs/runbook-deploy.md)).
- A write to the `CONFIG` partition can now open a channel, not only change settings.
- The Slack app needs `channels:read` and `groups:read`; without them a link is refused naming the scope.
- Each change leaves one log line: actor, channel, action, target id.
- Two Lambda containers can disagree on a new link for up to 60 seconds.
- Rolling back the routes leaves the links working; rolling back the gate leaves only the declared channels.

## Adoption Impact

[ADR-015](../tech/adr/adr-015-web-console-and-identity.md), [ADR-018](../tech/adr/adr-018-console-managed-secrets.md), `architecture.md`, `infrastructure.md`, `ux-ui.md`, `boundedcontext/collaboration.md`, runbooks and setup docs updated.
