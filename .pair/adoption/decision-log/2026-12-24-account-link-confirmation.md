# Decision: Two-sided confirmation to link a chat user to a Google account

## Date

2026-12-24

## Status

Active

## Category

Security

## Context

[#155](https://github.com/foomakers/foo-tag/issues/155) links a Slack or Telegram user to the Google account that signs in to the console. The bot answers in the thread: everyone there sees the link, Telegram has no private message in a group, and a channel admin can answer other people's questions. The link alone proves nothing about who opens it.

## Decision

- **Two proofs.** The Google account confirms on the console page naming the chat user; then the chat user, identified by the platform, confirms in the thread the question naming the account. Only that chat user can answer: channel admins are refused.
- **Token.** HMAC-SHA256 over workspace, chat user, thread, nonce, generation and expiry, keyed by `LINK_SIGNING_KEY`. 10 minutes (`LINK_TTL_MINUTES`), single use, carried in the URL fragment. Never logged.
- **One-to-one per workspace.** One conditional write; a second link for either side is refused.
- **Unlink.** The chat user asks with `unlink` and confirms in the thread. Each unlink increments the chat user's generation: tokens, redemptions and confirmations of an earlier one can no longer link or unlink. `link` then starts over with both proofs.
- **Console → service handoff** ([ADR-015](../tech/adr/adr-015-web-console-and-identity.md)). `POST /api/link/preview` and `POST /api/link/confirm`, both with session and `Origin` check, token in the body. Confirm redeems the token through `IdentityLinkStore`, then queues `link-confirmation` (group = conversation, dedup id = token id). The console role reaches only the identity partitions of the table and may send to the queue.
- **No grants.** Linking, unlinking and relinking change no role, allowlist or membership.

## Alternatives Considered

- **First opener wins.** Anyone in the thread could take the identity.
- **Private delivery of the link.** Not available in Telegram groups; private chats are out of scope.
- **Telegram login buttons.** One client only, a second mechanism to keep.
- **Redeem in the service.** The page could not tell the user that a link was already used.

## Consequences

- Someone else can spend a link by opening it: nothing is linked without the chat user's confirmation, who asks for a new one.
- If the queue refuses the handoff the link is spent too: the page asks for a new one.
- The page names the chat user by platform id: the core has no display names.
- The worker posts the question on both clients. Telegram answers arrive at the host's polling, so that host must use the stack's DynamoDB table (`STORAGE=dynamodb`).
- Rotating `LINK_SIGNING_KEY` voids the links not yet used. Removing it disables `link`; existing links stay stored and `unlink` still works.

## Adoption Impact

`infrastructure.md`, `ux-ui.md`, `boundedcontext/collaboration.md`, deploy runbook and setup docs updated.
