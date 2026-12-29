# Decision: Setup state from configuration, console Slack tokens over the environment

## Date

2026-12-24

## Status

Active

## Category

Convention Adoption

## Context

[#174](https://github.com/foomakers/foo-tag/issues/174) lets an org admin connect Slack and the first AI provider from the console. Slack tokens lived only in the environment, and the service refused to start without a chat client and an Anthropic key.

## Decision

- **State is read, not saved.** The chat step is complete when Slack tokens exist, in the console or the environment, or Telegram is configured. The provider step is complete when one provider is on with a key and at least one model: a key alone, as with only `OPENAI_API_KEY` in the environment, leaves it open, and the step asks for that provider's models. The first incomplete step is the one shown.
- **Tokens as [ADR-018](../tech/adr/adr-018-console-managed-secrets.md) keys.** `slack/bot-token` and `slack/signing-secret` in the `SecretStore`. Their references and the bot identity are one write on the workspace item, so a failed save keeps the previous connection. The environment seed never overwrites it.
- **Checked before stored.** Bot token with `auth.test`, scopes against the manifest, signing secret by format. If Slack does not list the scopes, the token is accepted and reported as not verified.
- **Console over environment.** A saved connection wins. If its secret cannot be read there is no connection: never a silent return to the environment tokens. A process without `KEYS_PATH` keeps the environment ones.
- **The service starts with no chat client and no provider.** The ingress answers 503 before any write until a signing secret exists. Hosts have no console: they still refuse to start without a chat client and `ANTHROPIC_API_KEY`.
- **The console reads the bot token, only that one**, like the GitHub App key ([ADR-020](../tech/adr/adr-020-console-managed-github-app.md)): to [look channels up](./2026-12-24-link-channels-from-console.md) and to check the connection for the dashboard. Without it, a Slack connected here could not link its first channel. It never reads the signing secret and shows neither.
- **Setup is the org admin's home while a step is missing.** The dashboard has its own address, `/dashboard`.
- **At most 60 seconds** for a replaced token. A missing one is asked again at every request, so the Request URL can be retried right after saving.

## Alternatives Considered

- **A saved progress record**: it can drift from what is configured.
- **Tokens in the environment parameter, restart after setup**: the console would have to rewrite every service secret.
- **Channel lookup through the worker**, with a console that never reads a token: a queue round trip for each lookup.
- **App-level token and Socket Mode**: the console exists only on the serverless stack, which receives events over HTTP.

## Consequences

- The console role holds a token that can post as the bot. Saved but unreadable, Slack shows as down.
- The manifest asks `channels:read` and `groups:read` too: replacing the token of an app without them is refused until they are added.
- Sandboxes still need the Anthropic key of the environment, also for a pi run on another provider ([ADR-021](../tech/adr/adr-021-sandbox-start-from-environment.md)): with a console key only, chat answers and sandbox runs are refused, and no environment is seeded.
- A docker-pi runner created before this version has no `KEYS_PATH`: it keeps the environment token until its environment file is updated.
- To return to the environment tokens, delete the item `pk = CONFIG`, `sk = WORKSPACE#slack`.
- Unverified on a real workspace: the scope list on `auth.test` (`x-oauth-scopes`), and when Slack checks the Request URL.

## Adoption Impact

`infrastructure.md` Secrets and `boundedcontext/slack.md` updated.
