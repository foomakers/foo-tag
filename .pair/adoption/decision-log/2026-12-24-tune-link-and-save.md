# Decision: Tune link bound to thread and requester; save applied through the thread queue

## Date

2026-12-24

## Status

Active

## Category

Security

## Context

[#159](https://github.com/foomakers/foo-tag/issues/159) lets a channel member change the model, effort and Connectors of one thread from a console page. The bot answers `tune` in the thread, so everyone there sees the link. A change must not race the answers of that thread.

## Decision

- **Link.** The token of the [account link](./2026-12-24-account-link-confirmation.md) with purpose `tune`: neither page accepts the other's. Bound to workspace, thread, chat user and generation; same key and TTL (10 minutes). Reusable until it expires, because opening it changes nothing.
- **Access.** On open, on save and again in the worker: valid token → its chat user linked to the session's account → that chat user on the channel allowlist now. The thread comes only from the token, the account only from the session. Every refusal answers the same, without a reason.
- **Allowlist, not roles.** The check names the token's chat user, so it asks the allowlist directly instead of `can`: an org admin needs the channel allowlist to tune, as to write `tune`.
- **Unlinked requester.** The API answers with an account link for the same chat user and thread. It proves nothing more than `link` does: the chat confirmation still decides.
- **Values.** Allowed models ([ADR-017](../tech/adr/adr-017-multi-provider-model-access.md)), and Connectors enabled for the channel ([ADR-016](../tech/adr/adr-016-connector-gateway.md)). Per field: thread, channel, org. A default clears the override.
- **Save.** The console queues a `tune` message in the conversation's FIFO group ([ADR-011](../tech/adr/adr-011-lambda-sqs-fifo-transport.md)); the worker checks it again, applies it and posts one note, recorded in the publish ledger. The token must be valid when the save is accepted, not when the queue delivers it.
- **Table access.** The console role may only read (`GetItem`) the `THREAD_SETTINGS` partition: Tune has to show the current values. Only the worker writes them.

## Alternatives Considered

- **Thread-only link.** Anyone who sees it could act as someone else.
- **Write from the console.** No order with the thread's answers, and the note would need the chat tokens in the console.
- **Single-use link.** A reload or a second change would need a new `tune`.
- **No table access for the console.** The page could not show the effective settings.

## Consequences

- The page confirms that a save was sent, not applied: the note in the thread is the confirmation. A save refused by the worker posts nothing and is logged as `tune.refused`.
- If the note cannot be posted the previous settings are restored and SQS delivers the save again. A crash between the write and the note is the one case that leaves a change without a note.
- A single host has no console, so no save reaches it. Telegram turns run on the host: they read the settings when they start, so a save applies from the next one.
- The channel level is the [#158](https://github.com/foomakers/foo-tag/issues/158) channel default. A thread choice replaces it, so a thread may select any Connector enabled for the channel.
- Removing the `tune` routes leaves the saved overrides in effect until cleared.

## Adoption Impact

`infrastructure.md`, `ux-ui.md`, `boundedcontext/collaboration.md`, `boundedcontext/session.md`, deploy runbook and user docs updated.
